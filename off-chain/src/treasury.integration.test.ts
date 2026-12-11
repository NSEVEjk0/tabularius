import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";
import {
  decodeReceiptDatum,
  decodeTreasuryDatum,
  lovelaceOf,
  TreasuryContract,
} from "./treasury.js";

// Full create→disburse round-trip against a real local devnet. It runs only
// when a devnet is running (INDEXER_URL) and the on-chain blueprint was bundled;
// otherwise it skips so the ordinary `just test` stays green.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet");
}

async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

(canRun ? describe : describe.skip)("Tabularius round-trip on a Yaci devnet", () => {
  it("locks a treasury, pays two payees, writes a receipt and advances spent", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const walletFor = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      return wallet;
    };

    const main = await walletFor();
    const payeeOne = await walletFor();
    const payeeTwo = await walletFor();
    const reserve = await walletFor();
    const receipt = await walletFor();

    const mainAddress = await main.getChangeAddress();
    const payeeOneAddress = await payeeOne.getChangeAddress();
    const payeeTwoAddress = await payeeTwo.getChangeAddress();
    const reserveAddress = await reserve.getChangeAddress();
    const receiptAddress = await receipt.getChangeAddress();

    await provider.addressTopup(mainAddress, "1000");
    await provider.addressTopup(mainAddress, "10000");
    await poll(
      () => provider.fetchAddressUTxOs(mainAddress),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    // Launch the ContractsLibrary Settings instance this treasury is bound to.
    const settingsInput = { provider, wallet: main, network };
    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await launch.built.sign();
    await launch.built.submit();
    await waitForTx(provider, launch.built.txHash);
    const settings = new ProtocolSettings({
      ...settingsInput,
      deployment: launch.deployment,
    });
    expect(await settings.read()).toEqual({ paused: false, pending: null });
    const settingsUtxo = (await settings.fetch()).utxo;

    const contract = new TreasuryContract({
      provider,
      network,
      wallet: main,
      settings: settings.ref,
    });

    const latest = await provider.get("blocks/latest");
    const nowMs = Number(latest?.time ?? Math.floor(Date.now() / 1000)) * 1000;
    // Plutus compares POSIX milliseconds. Yaci's ledger horizon is short, so
    // keep the window a couple of minutes wide.
    const periodStart = nowMs - 60_000;
    const periodEnd = nowMs + 120_000;

    const create = await contract.createTreasury({
      programId: "GR-2026-012",
      purposeId: "M2",
      template: "grant-payroll",
      council: [mainAddress],
      threshold: 1,
      budget: 50_000_000n,
      periodStart,
      periodEnd,
      perPayeeCap: 20_000_000n,
      payees: [payeeOneAddress, payeeTwoAddress],
      reserveBps: 1_000,
      reserveAddress,
      receiptAddress,
      receiptLovelace: 2_500_000n,
      funding: 60_000_000n,
    });
    await create.sign();
    await create.submit();
    await confirmed(provider, create.txHash);

    const treasuryUtxo = await contract.getTreasuryUtxo(create.txHash);
    expect(treasuryUtxo, "the create tx should produce a treasury UTxO").toBeDefined();
    const opened = decodeTreasuryDatum(
      treasuryUtxo!.output.plutusData!,
      lovelaceOf(treasuryUtxo!),
    );
    expect(opened.spent).toBe(0n);
    expect(opened.budget).toBe(50_000_000n);
    expect(opened.template).toBe("grant-payroll");

    const disburse = await contract.disburse(treasuryUtxo!, {
      settingsUtxo,
      entries: [
        { address: payeeOneAddress, amount: 10_000_000n, reference: "INV-1" },
        { address: payeeTwoAddress, amount: 5_000_000n, reference: "INV-2" },
      ],
      reserveAddress,
      receiptAddress,
      manifestHash: "a".repeat(64),
      batchReference: "2026-12",
      signers: [mainAddress],
      signerCount: 1,
      fee: 2_000_000n,
    });
    await disburse.sign();
    await disburse.submit();
    await confirmed(provider, disburse.txHash);

    // Payees received net (gross minus the 10% reserve).
    const one = await provider.fetchAddressUTxOs(payeeOneAddress);
    const two = await provider.fetchAddressUTxOs(payeeTwoAddress);
    expect(one.reduce((sum, u) => sum + lovelaceOf(u), 0n)).toBe(9_000_000n);
    expect(two.reduce((sum, u) => sum + lovelaceOf(u), 0n)).toBe(4_500_000n);

    // The reserve received exactly 10% of gross.
    const reserveUtxos = await provider.fetchAddressUTxOs(reserveAddress);
    expect(reserveUtxos.reduce((sum, u) => sum + lovelaceOf(u), 0n)).toBe(1_500_000n);

    // The receipt carries the exact batch accounting.
    const outputs = await provider.fetchUTxOs(disburse.txHash);
    const receiptUtxo = outputs.find((u) => u.output.address === receiptAddress);
    expect(receiptUtxo, "the disburse tx should produce a receipt UTxO").toBeDefined();
    const slip = decodeReceiptDatum(receiptUtxo!.output.plutusData!);
    expect(slip).toMatchObject({
      programId: "GR-2026-012",
      purposeId: "M2",
      template: "grant-payroll",
      manifestHash: "a".repeat(64),
      batchReference: "2026-12",
      gross: 15_000_000n,
      reserve: 1_500_000n,
      net: 13_500_000n,
      entryCount: 2,
      signerCount: 1,
      periodStart,
      periodEnd,
    });

    // The treasury change advanced `spent` and kept the rest of the funds.
    const treasuryChange = outputs.find((u) => u.output.address === contract.address);
    expect(treasuryChange, "the disburse tx should return the treasury").toBeDefined();
    const next = decodeTreasuryDatum(
      treasuryChange!.output.plutusData!,
      lovelaceOf(treasuryChange!),
    );
    expect(next.spent).toBe(15_000_000n);
    expect(next.lovelace).toBe(60_000_000n - 13_500_000n - 1_500_000n - 2_500_000n - 2_000_000n);

    // A second disbursement from the change UTxO must work on its own, without
    // re-reading the create tx or guessing which output is the treasury.
    const second = await contract.disburse(treasuryChange!, {
      settingsUtxo,
      entries: [
        { address: payeeOneAddress, amount: 5_000_000n, reference: "INV-3" },
        { address: payeeTwoAddress, amount: 5_000_000n, reference: "INV-4" },
      ],
      reserveAddress,
      receiptAddress,
      manifestHash: "b".repeat(64),
      batchReference: "2027-01",
      signers: [mainAddress],
      signerCount: 1,
      fee: 2_000_000n,
    });
    await second.sign();
    await second.submit();
    await confirmed(provider, second.txHash);

    const oneAfter = await provider.fetchAddressUTxOs(payeeOneAddress);
    const twoAfter = await provider.fetchAddressUTxOs(payeeTwoAddress);
    expect(oneAfter.reduce((sum, u) => sum + lovelaceOf(u), 0n)).toBe(13_500_000n);
    expect(twoAfter.reduce((sum, u) => sum + lovelaceOf(u), 0n)).toBe(9_000_000n);

    const secondOutputs = await provider.fetchUTxOs(second.txHash);
    const secondChange = secondOutputs.find(
      (u) => u.output.address === contract.address,
    );
    expect(secondChange, "the second disburse should return the treasury").toBeDefined();
    const afterSecond = decodeTreasuryDatum(
      secondChange!.output.plutusData!,
      lovelaceOf(secondChange!),
    );
    expect(afterSecond.spent).toBe(25_000_000n);

    // Close/recovery on a treasury whose release period has already ended.
    // The council recovers every remaining lovelace in one output.
    const expiredEnd = nowMs - 60_000;
    const closeCreate = await contract.createTreasury({
      programId: "GR-2026-013",
      purposeId: "M2",
      template: "grant-payroll",
      council: [mainAddress],
      threshold: 1,
      budget: 10_000_000n,
      periodStart: nowMs - 300_000,
      periodEnd: expiredEnd,
      perPayeeCap: 10_000_000n,
      payees: [payeeOneAddress],
      reserveBps: 1_000,
      reserveAddress,
      receiptAddress,
      receiptLovelace: 2_500_000n,
      funding: 20_000_000n,
      recoveryAddress: reserveAddress,
    });
    await closeCreate.sign();
    await closeCreate.submit();
    await confirmed(provider, closeCreate.txHash);
    const closeUtxo = await contract.getTreasuryUtxo(closeCreate.txHash);
    expect(closeUtxo, "the close fixture should lock a treasury").toBeDefined();

    const reserveBefore = (await provider.fetchAddressUTxOs(reserveAddress)).reduce(
      (sum, u) => sum + lovelaceOf(u),
      0n,
    );
    const closing = await contract.close(closeUtxo!, {
      recoveryAddress: reserveAddress,
      signers: [mainAddress],
      fee: 2_000_000n,
      validFrom: nowMs,
      validTo: nowMs + 120_000,
    });
    await closing.sign();
    await closing.submit();
    await confirmed(provider, closing.txHash);

    const reserveAfter = (await provider.fetchAddressUTxOs(reserveAddress)).reduce(
      (sum, u) => sum + lovelaceOf(u),
      0n,
    );
    expect(reserveAfter).toBe(reserveBefore + 18_000_000n);
    // The close tx spends the treasury and creates exactly one output, whose
    // value is the full remaining balance minus the fee. Yaci's tx endpoint
    // keeps returning spent outputs, so assert the shape of the close instead.
    const closeOutputs = await provider.fetchUTxOs(closing.txHash);
    expect(closeOutputs).toHaveLength(1);
    expect(closeOutputs[0]!.output.address).toBe(reserveAddress);
  }, 300_000);
});
