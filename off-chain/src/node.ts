import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  MeshWallet,
  type NetworkInput,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { KoiosProvider } from "@meshsdk/provider";

import { GiftCardContract } from "./contract.js";
import { chainTime, ProtocolSettings, type SettingsDeployment } from "./settings.js";
import { TreasuryContract } from "./treasury.js";
export * from "./manifest.js";

// Node-only helpers: reading configuration from the environment, persisting the
// Settings deployment, and wiring up a provider + wallet. Importing this in a
// browser bundle would pull in `node:fs` (via dotenv); frontends import the
// package root ("." → ./contract + ./settings), which already carries the
// bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;

type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  datum_hash?: string | null;
  inline_datum?: string | null;
  asset_list?: { policy_id: string; asset_name: string; quantity: string }[] | null;
};

function toUtxo(u: KoiosUtxo): UTxO {
  const amount = [{ unit: "lovelace", quantity: u.value }];
  for (const asset of u.asset_list ?? []) {
    amount.push({
      unit: asset.policy_id + asset.asset_name,
      quantity: asset.quantity,
    });
  }
  return {
    input: { txHash: u.tx_hash, outputIndex: u.tx_index },
    output: {
      address: u.address,
      amount,
      dataHash: u.datum_hash ?? undefined,
      plutusData: u.inline_datum ?? undefined,
    },
  };
}

/**
 * Koios' current REST API needs POST for address and tx lookups, while Mesh's
 * KoiosProvider still uses the older GET routes and silently returns [].
 * This thin subclass fixes the two reads the wallet and treasury need.
 */
class KoiosRestProvider extends KoiosProvider {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    super(baseUrl);
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  private async postJson(path: string, body: unknown): Promise<any> {
    const response = await fetch(`${this.baseUrl}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Koios ${path}: HTTP ${response.status}`);
    return response.json();
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const rows = (await this.postJson("address_utxos", {
      _addresses: [address],
    })) as KoiosUtxo[];
    const utxos = rows.map(toUtxo);
    return asset ? utxos.filter((u) => u.output.amount.some((a) => a.unit === asset)) : utxos;
  }

  async fetchProtocolParameters(epoch = Number.NaN) {
    let target = epoch;
    if (Number.isNaN(target)) {
      const response = await fetch(`${this.baseUrl}/tip`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`Koios tip: HTTP ${response.status}`);
      const tip = (await response.json()) as { epoch_no: number }[];
      target = tip[0]!.epoch_no;
    }
    const data = (await this.postJson("epoch_params", {
      _epoch_no: target,
    })) as Record<string, any>[];
    const p = data[0]!;
    return {
      coinsPerUtxoSize: p.coins_per_utxo_size,
      collateralPercent: p.collateral_percent,
      decentralisation: p.decentralisation,
      epoch: p.epoch_no,
      keyDeposit: p.key_deposit,
      maxBlockExMem: p.max_block_ex_mem.toString(),
      maxBlockExSteps: p.max_block_ex_steps.toString(),
      maxBlockHeaderSize: p.max_bh_size,
      maxBlockSize: p.max_block_size,
      maxCollateralInputs: p.max_collateral_inputs,
      maxTxExMem: p.max_tx_ex_mem.toString(),
      maxTxExSteps: p.max_tx_ex_steps.toString(),
      maxTxSize: p.max_tx_size,
      maxValSize: p.max_val_size,
      minFeeA: p.min_fee_a,
      minFeeB: p.min_fee_b,
      minFeeRefScriptCostPerByte: p.min_fee_ref_script_cost_per_byte,
      minPoolCost: p.min_pool_cost,
      poolDeposit: p.pool_deposit,
      priceMem: p.price_mem,
      priceStep: p.price_step,
    };
  }

  async fetchCostModels(epoch?: number): Promise<number[][]> {
    const data = (await this.postJson("epoch_params", {
      _epoch_no: epoch ?? null,
    })) as Record<string, any>[];
    const models = data[0]?.cost_models ?? {};
    return ["PlutusV1", "PlutusV2", "PlutusV3"]
      .filter((version) => Array.isArray(models[version]) && models[version].length > 0)
      .map((version) => models[version] as number[]);
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const rows = (await this.postJson("tx_info", { _tx_hashes: [hash] })) as {
      outputs?: {
        tx_hash: string;
        tx_index: number;
        address: string;
        value: string;
        datum_hash?: string | null;
        inline_datum?: string | null;
        asset_list?: { policy_id: string; asset_name: string; quantity: string }[] | null;
      }[];
    }[];
    const outputs = rows?.[0]?.outputs ?? [];
    const utxos = outputs.map(toUtxo);
    return index === undefined ? utxos : utxos.filter((u) => u.input.outputIndex === index);
  }
}
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • INDEXER_URL absent → Demeter's Blockfrost-compatible API, which needs
//     DEMETER_API_KEY.
export type ChainProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "koios"; url: string }
  | { kind: "blockfrost-key"; key: string }
  | { kind: "blockfrost"; url: string };

export type GiftCardEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
  submitApiUrl?: string;
  submitApiKey?: string;
};

export type EnvResult =
  | { ok: true; env: GiftCardEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * Connecting to a local devnet (INDEXER_URL set): requires MNEMONIC.
 * Connecting to Demeter (INDEXER_URL absent): requires DEMETER_API_KEY and
 * MNEMONIC. CARDANO_NETWORK is optional (preview | preprod | mainnet;
 * default preview).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const koiosUrl = (process.env.KOIOS_URL ?? "").trim();
  const blockfrostKey = (process.env.BLOCKFROST_KEY ?? "").trim();
  const blockfrostUrl = (process.env.BLOCKFROST_URL ?? "").trim();
  const submitApiUrl = (process.env.SUBMIT_API_URL ?? "").trim();
  const submitApiKey = (process.env.SUBMIT_API_KEY ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins over Demeter.
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (blockfrostUrl) {
    // A full Blockfrost-compatible URL, e.g. a Demeter project endpoint.
    provider = { kind: "blockfrost", url: blockfrostUrl };
  } else if (blockfrostKey) {
    provider = { kind: "blockfrost-key", key: blockfrostKey };
  } else if (koiosUrl) {
    // Koios is keyless on its public endpoints; an API key is optional.
    provider = { kind: "koios", url: koiosUrl };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    if (!apiKey) {
      missing.push(
        "DEMETER_API_KEY, KOIOS_URL, or a local devnet (INDEXER_URL)",
      );
    }
    provider = {
      kind: "blockfrost",
      url: demeterUrl(network in NETWORK_IDS ? network : "preview", apiKey),
    };
  }

  // A signing wallet is needed in both modes.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
      submitApiUrl: submitApiUrl || undefined,
      submitApiKey: submitApiKey || undefined,
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
/**
 * Koios (or any Mesh fetcher) for reads, plus a Cardano Submit API endpoint for
 * writes. Useful on Demeter where Blockfrost and Koios public submissions are
 * gated, but a hosted Submit API is available.
 */
class SubmitApiProvider extends KoiosRestProvider {
  private readonly submitUrl: string;
  private readonly submitKey?: string;

  constructor(baseUrl: string, submitUrl: string, submitKey?: string) {
    super(baseUrl);
    this.submitUrl = submitUrl.replace(/\/$/, "").replace(/\/api$/, "");
    this.submitKey = submitKey?.trim() || undefined;
  }

  async submitTx(txHex: string): Promise<string> {
    const endpoint = this.submitUrl.endsWith("/api/submit/tx")
      ? this.submitUrl
      : `${this.submitUrl}/api/submit/tx`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/cbor",
        ...(this.submitKey ? { "dmtr-api-key": this.submitKey } : {}),
      },
      body: Buffer.from(txHex, "hex"),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`Submit API HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    return body.replace(/^"|"$/g, "");
  }
}

export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "blockfrost-key") {
    return new BlockfrostProvider(config.key);
  }
  if (config.kind === "koios") {
    return new KoiosRestProvider(config.url);
  }
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  // A URL (not a project id) selects Mesh's custom-endpoint mode.
  return new BlockfrostProvider(config.url);
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: GiftCardEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Where the Settings deployment is persisted. It names public chain data (a
 * seed UTxO and a key hash), so committing it is safe; it is per network, and
 * a reset devnet needs a fresh `just settings-init`.
 */
export const DEPLOYMENT_FILE = "settings.json";

export function loadDeployment(path = DEPLOYMENT_FILE): SettingsDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as SettingsDeployment;
}

export function saveDeployment(
  deployment: SettingsDeployment,
  path = DEPLOYMENT_FILE,
): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/**
 * Wire up a provider (Yaci devnet or Demeter, per the environment) and a
 * mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: GiftCardEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the contracts share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const baseProvider = createProvider(env.provider);
  const provider = env.submitApiUrl
    ? (new SubmitApiProvider(
        env.provider.kind === "yaci" ? env.provider.url : env.provider.kind === "koios" ? env.provider.url : "https://preprod.koios.rest/api/v1",
        env.submitApiUrl,
        env.submitApiKey,
      ) as ChainProvider)
    : baseProvider;
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * a GiftCardContract gated by it. Backend convenience; a frontend constructs
 * ProtocolSettings / GiftCardContract directly with its own wallet.
 */
export async function createTreasuryContractFromEnv(options: {
  env: GiftCardEnv;
  deployment: SettingsDeployment;
}): Promise<{
  contract: TreasuryContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const contract = new TreasuryContract({
    provider,
    network,
    wallet,
    settings: settings.ref,
  });
  return { contract, settings, wallet, provider };
}

export async function createGiftCardContractFromEnv(options: {
  env: GiftCardEnv;
  deployment: SettingsDeployment;
}): Promise<{
  contract: GiftCardContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const contract = new GiftCardContract({
    provider,
    network,
    wallet,
    settings: settings.ref,
  });

  return { contract, settings, wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on Demeter (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
