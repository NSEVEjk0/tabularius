import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import {
  canonicalManifest,
  makeManifest,
  manifestHash,
} from "./manifest.js";

import { hasBundledBlueprint } from "./contract.js";
import {
  ADA,
  Denomination,
  getTreasuryValidators,
  TreasuryTemplate,
} from "./treasury.js";
import {
  createTreasuryContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type GiftCardEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start`, the Settings lifecycle,
// and the treasury commands. It submits real transactions when the blueprint is
// bundled and the required environment variables are present, and prints
// guidance otherwise.
//
//   npm start                                  # blueprint + env + Settings state
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply the pause flag
//   npx tsx src/cli.ts create <config.json>    # lock a treasury
//   npx tsx src/cli.ts disburse <batch.json>   # run one disbursement

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  const full = resolve(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf-8"));
  } catch (err) {
    throw new Error(`Could not read ${full}: ${err instanceof Error ? err.message : err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${full} must contain a JSON object`);
  }
  return parsed as Json;
}

function str(value: unknown, name: string, fallback?: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing string field "${name}"`);
}

function big(value: unknown, name: string): bigint {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`Field "${name}" must be a decimal string or number`);
  }
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw new Error(`Field "${name}" must be a non-negative integer`);
  return BigInt(text);
}

function int(value: unknown, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Field "${name}" must be an integer`);
  return parsed;
}

function denomination(value: unknown): Denomination {
  if (value === undefined || value === "ada") return ADA;
  if (value && typeof value === "object") {
    const raw = value as Json;
    return {
      kind: "asset",
      policyId: str(raw.policyId, "denomination.policyId"),
      assetName: str(raw.assetName, "denomination.assetName"),
    };
  }
  throw new Error('Field "denomination" must be "ada" or { policyId, assetName }');
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`Field "${name}" must be an array of strings`);
  }
  return value as string[];
}

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first: just -f ../on-chain/Justfile build");
    return;
  }

  const { spend } = getTreasuryValidators();
  console.log("Tabularius is ready.");
  console.log(`  treasury validator: ${spend.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings } = await createTreasuryContractFromEnv({
    env: env.env,
    deployment,
  });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): GiftCardEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createTreasuryContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  const settings = new ProtocolSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    deployment,
  });
  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  settings address: ${settings.ref.address}`);
  console.log(`  settings policy:  ${settings.ref.policyId}`);
  console.log(`  settings token:   ${settings.ref.tokenName}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; treasuries are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter + 1_000);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function create(path: string): Promise<void> {
  const config = readJson(path);
  const { contract, wallet, provider } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const built = await contract.createTreasury({
    programId: str(config.programId, "programId"),
    purposeId: str(config.purposeId, "purposeId"),
    template: str(config.template, "template") as TreasuryTemplate,
    denomination: denomination(config.denomination),
    council: strings(config.council, "council"),
    threshold: int(config.threshold, "threshold"),
    budget: big(config.budget, "budget"),
    spent: config.spent === undefined ? 0n : big(config.spent, "spent"),
    periodStart: int(config.periodStart, "periodStart"),
    periodEnd: int(config.periodEnd, "periodEnd"),
    perPayeeCap: big(config.perPayeeCap, "perPayeeCap"),
    payees: strings(config.payees, "payees"),
    reserveBps: int(config.reserveBps, "reserveBps"),
    reserveAddress: str(config.reserveAddress, "reserveAddress"),
    receiptAddress: str(config.receiptAddress, "receiptAddress"),
    recoveryAddress:
      config.recoveryAddress === undefined
        ? undefined
        : str(config.recoveryAddress, "recoveryAddress"),
    feeCap:
      config.feeCap === undefined ? undefined : big(config.feeCap, "feeCap"),
    receiptLovelace:
      config.receiptLovelace === undefined
        ? undefined
        : big(config.receiptLovelace, "receiptLovelace"),
    funding: config.funding === undefined ? undefined : big(config.funding, "funding"),
    assetFunding:
      config.assetFunding === undefined
        ? undefined
        : big(config.assetFunding, "assetFunding"),
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);

  console.log(`Treasury ${config.programId} created.`);
  console.log(`  script: ${contract.address}`);
  console.log(`  tx:     ${built.txHash}`);
  console.log("Run a disbursement with:");
  console.log("  npx tsx src/cli.ts disburse <batch.json>");
}

function batchEntries(batch: Json) {
  const entries = Array.isArray(batch.entries) ? batch.entries : [];
  if (entries.length === 0) throw new Error('Field "entries" must be a non-empty array');
  return entries.map((raw, index) => {
    const entry = raw as Json;
    return {
      address: str(entry.address, `entries[${index}].address`),
      amount: big(entry.amount, `entries[${index}].amount`),
      reference: str(entry.reference, `entries[${index}].reference`),
    };
  });
}

/**
 * Recompute the canonical manifest hash from the batch itself. A supplied
 * manifestHash is an *assertion* by the approver: if it disagrees with the
 * payout rows in the file, the file was edited after approval and we refuse.
 */
function manifestFor(batch: Json) {
  const manifest = makeManifest({
    batchReference: str(batch.batchReference, "batchReference"),
    treasuryTxHash: str(batch.treasuryTxHash, "treasuryTxHash"),
    entries: batchEntries(batch),
  });
  const hash = manifestHash(manifest);
  if (batch.manifestHash !== undefined) {
    const supplied = String(batch.manifestHash).trim().toLowerCase();
    if (supplied !== hash) {
      throw new Error(
        `manifestHash does not match the batch contents.\n` +
          `  file:     ${supplied || "(empty)"}\n` +
          `  computed: ${hash}\n` +
          `The payout rows changed after approval; regenerate with \`manifest ${"<batch>"}\`.`,
      );
    }
  }
  return { manifest, hash };
}

/** Write the canonical manifest + digest so a receipt can be checked offline. */
async function manifest(path: string): Promise<void> {
  const batch = readJson(path);
  const { manifest: canonical, hash } = manifestFor(batch);
  const out = resolve(dirname(resolve(path)), `${basename(path, ".json")}.manifest.json`);
  writeFileSync(out, canonicalManifest(canonical));
  console.log("Canonical disbursement manifest written.");
  console.log(`  file:   ${out}`);
  console.log(`  sha256: ${hash}`);
  console.log("  verify: shasum -a 256 " + out);
}

async function disburse(path: string): Promise<void> {
  const batch = readJson(path);
  const { contract, settings, provider } = await connect();
  const settingsUtxo = (await settings.fetch()).utxo;
  if ((await settings.read()).paused) {
    throw new Error("The protocol is paused; run `unpause` first");
  }

  const treasuryTx = str(batch.treasuryTxHash, "treasuryTxHash");
  const treasuryOutputIndex =
    batch.treasuryOutputIndex === undefined
      ? undefined
      : int(batch.treasuryOutputIndex, "treasuryOutputIndex");
  const treasuryUtxo = await contract.getTreasuryUtxo(
    treasuryTx,
    treasuryOutputIndex,
  );
  if (!treasuryUtxo) {
    throw new Error(`No treasury UTxO found in transaction ${treasuryTx}`);
  }

  const entries = batchEntries(batch);
  const { manifest: canonical, hash } = manifestFor(batch);

  const built = await contract.disburse(treasuryUtxo, {
    settingsUtxo,
    entries,
    reserveAddress: str(batch.reserveAddress, "reserveAddress"),
    receiptAddress: str(batch.receiptAddress, "receiptAddress"),
    manifestHash: hash,
    batchReference: str(batch.batchReference, "batchReference"),
    signers: batch.signers === undefined ? [] : strings(batch.signers, "signers"),
    signerCount:
      batch.signerCount === undefined ? undefined : int(batch.signerCount, "signerCount"),
    validFrom: batch.validFrom === undefined ? undefined : int(batch.validFrom, "validFrom"),
    validTo: batch.validTo === undefined ? undefined : int(batch.validTo, "validTo"),
    fee: batch.fee === undefined ? undefined : big(batch.fee, "fee"),
    receiptLovelace:
      batch.receiptLovelace === undefined
        ? undefined
        : big(batch.receiptLovelace, "receiptLovelace"),
    minChange:
      batch.minChange === undefined ? undefined : big(batch.minChange, "minChange"),
  });
  await built.sign();
  await built.submit();

  const receipt = {
    protocol: "Tabularius",
    receipt_type: "onchain_disbursement",
    program_id: batch.programId ?? null,
    purpose_id: batch.purposeId ?? null,
    batch_reference: batch.batchReference,
    manifest_hash: hash,
    manifest: canonical,
    receipt_recipe:
      "sha256 of canonicalManifest(): compact JSON, fixed key order, no newline",
    treasury_tx: treasuryTx,
    disbursement_tx: built.txHash,
    entries: entries.map((entry) => ({
      address: entry.address,
      amount: entry.amount.toString(),
      reference: entry.reference,
    })),
    recorded_at: new Date().toISOString(),
  };
  const out = resolve(`tabularius-receipt-${batch.batchReference}.json`);
  writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
  await waitForTx(provider, built.txHash);

  console.log("Disbursement submitted.");
  console.log(`  tx:      ${built.txHash}`);
  console.log(`  receipt: ${out}`);
}

async function close(path: string): Promise<void> {
  const config = readJson(path);
  const { contract, provider } = await connect();
  const treasuryTx = str(config.treasuryTxHash, "treasuryTxHash");
  const index =
    config.treasuryOutputIndex === undefined
      ? undefined
      : int(config.treasuryOutputIndex, "treasuryOutputIndex");
  const treasuryUtxo = await contract.getTreasuryUtxo(treasuryTx, index);
  if (!treasuryUtxo) throw new Error(`No treasury UTxO found in ${treasuryTx}`);
  const built = await contract.close(treasuryUtxo, {
    recoveryAddress: str(config.recoveryAddress, "recoveryAddress"),
    signers: config.signers === undefined ? [] : strings(config.signers, "signers"),
    validFrom: config.validFrom === undefined ? undefined : int(config.validFrom, "validFrom"),
    validTo: config.validTo === undefined ? undefined : int(config.validTo, "validTo"),
    fee: config.fee === undefined ? undefined : big(config.fee, "fee"),
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash);
  console.log("Treasury closed; remaining funds sent to recovery.");
  console.log(`  tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "create":
      if (args.length < 1) throw new Error("usage: create <config.json>");
      await create(args[0]!);
      break;
    case "manifest":
      if (args.length < 1) throw new Error("usage: manifest <batch.json>");
      await manifest(args[0]!);
      break;
    case "disburse":
      if (args.length < 1) throw new Error("usage: disburse <batch.json>");
      await disburse(args[0]!);
      break;
    case "close":
      if (args.length < 1) throw new Error("usage: close <close.json>");
      await close(args[0]!);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | create | manifest | disburse | close",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
