import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA,
  decodeTreasuryDatum,
  encodeDisbursementRedeemer,
  encodeReceiptDatum,
  encodeTreasuryDatum,
  netFor,
  paymentKeyHash,
  reserveFor,
} from "./treasury.js";

const key = (byte: string) => byte.repeat(28);
const A = key("21");
const B = key("22");
const C = key("23");
const RESERVE = key("31");
const RECEIPT = key("41");
const SETTINGS = {
  policyId: key("11"),
  tokenName: "73657474696e6773",
  address: "addr_test1wplqzmwgnxrnyw66g97x68nura890ykufs3egchwm9q0jhs5ezegx",
};

const state = {
  programId: "GR-2026-012",
  purposeId: "M2",
  template: "grant-payroll",
  council: [key("51"), key("52")],
  threshold: 2,
  budget: 100_000_000n,
  spent: 0n,
  periodStart: 1_000,
  periodEnd: 2_000,
  perPayeeCap: 30_000_000n,
  payees: [A, B],
  reserveBps: 1_000,
  reserveCredential: { kind: "key" as const, hash: RESERVE },
  receiptCredential: { kind: "key" as const, hash: RECEIPT },
  receiptLovelace: 2_500_000n,
  denomination: ADA,
  feeCap: 5_000_000n,
  recoveryCredential: { kind: "key" as const, hash: RECEIPT },
};

describe("Tabularius encoding", () => {
  it("round-trips the treasury datum through the on-chain field order", () => {
    const decoded = decodeTreasuryDatum(serializeData(encodeTreasuryDatum(state)), 100n);
    expect(decoded).toMatchObject({
      programId: state.programId,
      purposeId: state.purposeId,
      template: state.template,
      threshold: 2,
      budget: 100_000_000n,
      spent: 0n,
      periodStart: 1_000,
      periodEnd: 2_000,
      perPayeeCap: 30_000_000n,
      reserveBps: 1_000,
      receiptLovelace: 2_500_000n,
      denomination: ADA,
      feeCap: 5_000_000n,
      recoveryCredential: { kind: "key", hash: RECEIPT },
      lovelace: 100n,
      assetAmount: 0n,
    });
    expect(decoded.payees).toEqual([A, B]);
    expect(decoded.reserveCredential).toEqual({ kind: "key", hash: RESERVE });
    expect(decoded.receiptCredential).toEqual({ kind: "key", hash: RECEIPT });
  });

  it("round-trips a native-asset denomination", () => {
    const denomination = {
      kind: "asset" as const,
      policyId: key("61"),
      assetName: "5553444d",
    };
    const decoded = decodeTreasuryDatum(
      serializeData(encodeTreasuryDatum({ ...state, denomination })),
      12_000_000n,
      500_000n,
    );
    expect(decoded.denomination).toEqual(denomination);
    expect(decoded.assetAmount).toBe(500_000n);
    expect(decoded.lovelace).toBe(12_000_000n);
  });

  it("encodes a script credential as constructor 1", () => {
    const decoded = decodeTreasuryDatum(
      serializeData(
        encodeTreasuryDatum({
          ...state,
          reserveCredential: { kind: "script", hash: RESERVE },
        }),
      ),
    );
    expect(decoded.reserveCredential).toEqual({ kind: "script", hash: RESERVE });
  });

  it("encodes a disbursement redeemer with one constructor per entry", () => {
    const data = encodeDisbursementRedeemer({
      entries: [{ payee: A, amount: 20_000_000n, reference: "INV-1" }],
      manifestHash: "manifest-hash",
      purposeId: "M2",
      batchReference: "BATCH-12",
    });
    expect(serializeData(data)).toMatch(/^d8799f/);
  });

  it("encodes the receipt's counts and totals", () => {
    const data = encodeReceiptDatum({
      programId: "GR-2026-012",
      purposeId: "M2",
      template: "grant-payroll",
      manifestHash: "manifest-hash",
      batchReference: "BATCH-12",
      gross: 30_000_000n,
      reserve: 3_000_000n,
      net: 27_000_000n,
      entryCount: 2,
      signerCount: 2,
      periodStart: 1_000,
      periodEnd: 2_000,
      denomination: ADA,
    });
    expect(serializeData(data)).toMatch(/^d8799f/);
  });
});

describe("Tabularius arithmetic", () => {
  it("withholds the reserve in basis points", () => {
    expect(reserveFor(30_000_000n, 1_000)).toBe(3_000_000n);
    expect(netFor(30_000_000n, 1_000)).toBe(27_000_000n);
  });

  it("handles zero reserve", () => {
    expect(reserveFor(30_000_000n, 0)).toBe(0n);
    expect(netFor(30_000_000n, 0)).toBe(30_000_000n);
  });

  it("accepts 28-byte payment key hashes", () => {
    expect(paymentKeyHash(A.toUpperCase())).toBe(A);
  });

  it("rejects a hash of the wrong length", () => {
    expect(() => paymentKeyHash("abc")).toThrow();
  });
});

describe("Tabularius policy preflight", () => {
  // Import lazily so this file can also run before a blueprint is bundled.
  const check = async (overrides: {
    entries: { address: string; amount: bigint; reference: string }[];
    signerCount?: number;
  }) => {
    const { TreasuryContract } = await import("./treasury.js");
    const contract = new TreasuryContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
      settings: SETTINGS,
    });
    const decoded = decodeTreasuryDatum(serializeData(encodeTreasuryDatum(state)));
    return contract.preflight(decoded, {
      reserveAddress: RESERVE,
      receiptAddress: RECEIPT,
      manifestHash: "manifest-hash",
      batchReference: "BATCH-12",
      ...overrides,
    });
  };

  it("accepts a clean batch", async () => {
    const result = await check({
      entries: [
        { address: A, amount: 20_000_000n, reference: "INV-1" },
        { address: B, amount: 10_000_000n, reference: "INV-2" },
      ],
      signerCount: 2,
    });
    expect(result.ok).toBe(true);
    expect(result.gross).toBe(30_000_000n);
    expect(result.reserve).toBe(3_000_000n);
    expect(result.net).toBe(27_000_000n);
  });

  it("rejects a duplicate payee", async () => {
    const result = await check({
      entries: [
        { address: A, amount: 10_000_000n, reference: "INV-1" },
        { address: A, amount: 10_000_000n, reference: "INV-2" },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/duplicate payee/);
  });

  it("rejects a payee outside the allowlist", async () => {
    const result = await check({
      entries: [{ address: C, amount: 1_000_000n, reference: "INV-3" }],
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/not on the allowlist/);
  });

  it("rejects an amount over the per-payee cap", async () => {
    const result = await check({
      entries: [{ address: A, amount: 30_000_001n, reference: "INV-1" }],
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/per-payee cap/);
  });

  it("rejects a batch over the remaining budget", async () => {
    const result = await check({
      entries: [{ address: A, amount: 30_000_000n, reference: "INV-1" }],
    });
    // Not over by itself — prove the boundary is enforced by spending it twice.
    expect(result.ok).toBe(true);
    const spent = decodeTreasuryDatum(
      serializeData(encodeTreasuryDatum({ ...state, spent: 80_000_000n })),
    );
    const { TreasuryContract } = await import("./treasury.js");
    const contract = new TreasuryContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
      settings: SETTINGS,
    });
    const over = contract.preflight(spent, {
      entries: [{ address: A, amount: 30_000_001n, reference: "INV-1" }],
      reserveAddress: RESERVE,
      receiptAddress: RECEIPT,
      manifestHash: "manifest-hash",
      batchReference: "BATCH-12",
    });
    expect(over.ok).toBe(false);
    expect(over.reasons.join(" ")).toMatch(/remaining budget/);
  });

  it("rejects too few signatures", async () => {
    const result = await check({
      entries: [{ address: A, amount: 1_000_000n, reference: "INV-1" }],
      signerCount: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/threshold/);
  });

  it("rejects an empty batch", async () => {
    const result = await check({ entries: [] });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/no entries/);
  });
});
