import {
  applyParamsToScript,
  BuiltTx,
  deserializeAddress,
  deserializeDatum,
  guard,
  IFetcher,
  ISubmitter,
  mConStr,
  mCredential,
  NetworkInput,
  output,
  referenceInput,
  resolvePaymentKeyHash,
  spend,
  TxBuilder,
  TxPart,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint, Blueprint, findValidator, SettingsRef } from "./contract.js";
import { decodeSettings } from "./settings.js";

// Tabularius off-chain bindings.
//
// The on-chain policy is one validator for three disbursement templates:
// grant payroll, vendor payouts and DAO contributor payroll. This module
// builds the two transactions the policy needs — locking a treasury and
// releasing one disbursement — and encodes the datum/redeemer exactly as the
// Aiken types declare them (field order is the ABI).

export const TREASURY_TEMPLATES = [
  "grant-payroll",
  "vendor-payouts",
  "dao-payroll",
] as const;

export type TreasuryTemplate = (typeof TREASURY_TEMPLATES)[number] | (string & {});

export type TreasuryProvider = IFetcher & ISubmitter;

/**
 * What a treasury pays in. One treasury has one denomination, chosen at
 * creation; any Cardano native asset is supported. Exact asset accounting is
 * the reason for one denomination per treasury.
 */
export type Denomination =
  | { kind: "ada" }
  | { kind: "asset"; policyId: string; assetName: string };

export const ADA: Denomination = { kind: "ada" };

/** The Mesh unit for a denomination: "lovelace" or policy id + asset name. */
export function denominationUnit(denomination: Denomination): string {
  return denomination.kind === "ada"
    ? "lovelace"
    : denomination.policyId + denomination.assetName;
}

export function isAda(denomination: Denomination): boolean {
  return denomination.kind === "ada";
}

export type TreasuryScripts = {
  /** Compiled `treasury.spend` validator, with the Settings parameters applied. */
  spendScript: string;
  /** The parameterised treasury script address. */
  address: string;
};

export type TreasuryConfig = {
  /** Grant, programme or budget identifier. */
  programId: string;
  /** Milestone, cycle, quarter or other purpose label. */
  purposeId: string;
  template: TreasuryTemplate;
  /** Council members, as bech32 addresses or payment key hashes. */
  council: string[];
  /** Signatures required to release a disbursement. */
  threshold: number;
  /** What the treasury pays in. Defaults to ADA. */
  denomination?: Denomination;
  /** Maximum total gross the treasury may disburse, in denomination units. */
  budget: bigint;
  spent?: bigint;
  /** First instant a disbursement may be valid, POSIX milliseconds. */
  periodStart: number;
  /** Last instant a disbursement may be valid, POSIX milliseconds. */
  periodEnd: number;
  /** Maximum gross for one payee in one batch, in denomination units. */
  perPayeeCap: bigint;
  /** Allowlisted payees, as bech32 addresses or payment key hashes. */
  payees: string[];
  /** Share of each gross payment withheld into the reserve, in basis points. */
  reserveBps: number;
  /** Address that receives withheld reserve. */
  reserveAddress: string;
  /** Address that receives the audit receipt UTxO. */
  receiptAddress: string;
  /** Council-only recovery destination. Defaults to the reserve address. */
  recoveryAddress?: string;
  /** Maximum transaction fee the policy accepts, in lovelace. Default 5 ADA. */
  feeCap?: bigint;
  /** Lovelace locked in the receipt output. Default 2.5 ADA. */
  receiptLovelace?: bigint;
  /**
   * Lovelace locked in the initial treasury output. For ADA this defaults to
   * `budget`; for a native asset it defaults to a 10 ADA fee/min-UTxO buffer.
   */
  funding?: bigint;
  /** Asset quantity locked in the initial treasury output. Defaults to `budget`. */
  assetFunding?: bigint;
};

/** A decoded treasury datum, with addresses resolved for display. */
export type TreasuryState = {
  programId: string;
  purposeId: string;
  template: string;
  council: string[];
  threshold: number;
  budget: bigint;
  spent: bigint;
  periodStart: number;
  periodEnd: number;
  perPayeeCap: bigint;
  payees: string[];
  reserveBps: number;
  reserveCredential: TreasuryCredential;
  receiptCredential: TreasuryCredential;
  receiptLovelace: bigint;
  denomination: Denomination;
  feeCap: bigint;
  recoveryCredential: TreasuryCredential;
  lovelace: bigint;
  assetAmount: bigint;
};

export type TreasuryCredential = {
  kind: "key" | "script";
  hash: string;
};

export type PayeeEntry = {
  /** Where the net payment goes (bech32 address). */
  address: string;
  /** Gross amount for this payee, in the treasury's denomination. */
  amount: bigint;
  /** Invoice, ticket or line reference carried into the audit trail. */
  reference: string;
};

export type DisburseOptions = {
  entries: PayeeEntry[];
  /** The Settings UTxO, supplied as a reference input (pause gate). */
  settingsUtxo: UTxO;
  /** Address that receives the withheld reserve; must match the datum. */
  reserveAddress: string;
  /** Address that receives the audit receipt; must match the datum. */
  receiptAddress: string;
  /** Hex or text digest of the payroll/vendor manifest. */
  manifestHash: string;
  /** Identifier for this batch, e.g. "2026-12". */
  batchReference: string;
  /** Council key hashes expected to sign. */
  signers?: string[];
  /**
   * Number of council signatures the receipt should record. Defaults to the
   * treasury threshold; signers must produce exactly this many signatures.
   */
  signerCount?: number;
  /** Defaults to the treasury's period bounds, POSIX milliseconds. */
  validFrom?: number;
  validTo?: number;
  /** Transaction fee paid from the treasury, in lovelace. Default 2 ADA. */
  fee?: bigint;
  /** Override the receipt output's lovelace (defaults to the datum value). */
  receiptLovelace?: bigint;
  /** Minimum lovelace left in the treasury change output. Default 2.5 ADA. */
  minChange?: bigint;
  /** ADA attached to each native-asset payee/reserve output. Default 2 ADA. */
  minOutputLovelace?: bigint;
};

const DEFAULT_RECEIPT_LOVELACE = 2_500_000n;
const DEFAULT_FEE = 2_000_000n;
const DEFAULT_MIN_CHANGE = 2_500_000n;
const DEFAULT_ASSET_MIN_OUTPUT = 2_000_000n;
const DEFAULT_ASSET_ADA_BUFFER = 30_000_000n;

/** The treasury validator bundled at build time. */
export function getTreasuryValidators(
  blueprint: Blueprint = bundledBlueprint as Blueprint,
): { spend: string } {
  if (!blueprint) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "first, then run the off-chain `just build`.",
    );
  }
  return { spend: findValidator(blueprint, "treasury.spend") };
}

function bytes(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof (value as { bytes?: unknown }).bytes === "string") {
    return (value as { bytes: string }).bytes;
  }
  throw new Error("Expected bytes in datum");
}

function integer(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (value && typeof (value as { int?: unknown }).int === "bigint") {
    return (value as { int: bigint }).int;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error("Expected an integer in datum");
}

function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray((value as { list?: unknown }).list)) {
    return (value as { list: unknown[] }).list;
  }
  throw new Error("Expected a list in datum");
}

function splitHex(value: string): Uint8Array {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex value: ${value.slice(0, 24)}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function text(value: unknown): string {
  const raw = bytes(value);
  try {
    return new TextDecoder().decode(splitHex(raw));
  } catch {
    return raw;
  }
}

function denominationData(denomination: Denomination) {
  return denomination.kind === "ada"
    ? mConStr(0, [])
    : mConStr(1, [denomination.policyId, denomination.assetName]);
}

function denominationOf(value: unknown): Denomination {
  const constructor = Number((value as { constructor?: bigint }).constructor ?? 0);
  const fields = (value as { fields?: unknown[] }).fields ?? [];
  if (constructor === 0) return ADA;
  return {
    kind: "asset",
    policyId: bytes(fields[0]),
    assetName: bytes(fields[1]),
  };
}

function credentialOf(value: unknown): TreasuryCredential {
  const constructor = Number((value as { constructor?: bigint }).constructor ?? 0);
  const fields = (value as { fields?: unknown[] }).fields ?? [];
  const hash = bytes(fields[0]);
  return { kind: constructor === 1 ? "script" : "key", hash };
}

/** Resolve a bech32 address or a hex payment key hash to a key hash. */
export function paymentKeyHash(addressOrHash: string): string {
  const value = addressOrHash.trim();
  if (/^[0-9a-fA-F]{56}$/.test(value)) return value.toLowerCase();
  try {
    return resolvePaymentKeyHash(value);
  } catch {
    throw new Error(`Expected a bech32 address or a 28-byte key hash: ${value}`);
  }
}

/** Resolve a bech32 address to the credential the validator stores. */
export function addressCredential(address: string): TreasuryCredential {
  const decoded = deserializeAddress(address.trim());
  if (decoded.scriptHash) return { kind: "script", hash: decoded.scriptHash };
  if (decoded.pubKeyHash) return { kind: "key", hash: decoded.pubKeyHash };
  throw new Error(`Address has no payment credential: ${address}`);
}

/** Lovelace held by a UTxO. */
export function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(entry?.quantity ?? 0);
}

/** The treasury denomination held by a UTxO. */
export function assetAmountOf(utxo: UTxO, denomination: Denomination): bigint {
  if (denomination.kind === "ada") return lovelaceOf(utxo);
  const entry = utxo.output.amount.find(
    (a) => a.unit === denominationUnit(denomination),
  );
  return BigInt(entry?.quantity ?? 0);
}

export function reserveFor(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / 10_000n;
}

export function netFor(amount: bigint, bps: number): bigint {
  return amount - reserveFor(amount, bps);
}

/** Encode the treasury datum exactly as the Aiken type declares it. */
export function encodeTreasuryDatum(config: {
  programId: string;
  purposeId: string;
  template: string;
  council: string[];
  threshold: number;
  budget: bigint;
  spent: bigint;
  periodStart: number;
  periodEnd: number;
  perPayeeCap: bigint;
  payees: string[];
  reserveBps: number;
  reserveCredential: TreasuryCredential;
  receiptCredential: TreasuryCredential;
  receiptLovelace: bigint;
  denomination: Denomination;
  feeCap: bigint;
  recoveryCredential: TreasuryCredential;
}) {
  return mConStr(0, [
    config.programId,
    config.purposeId,
    config.template,
    config.council,
    config.threshold,
    config.budget,
    config.spent,
    config.periodStart,
    config.periodEnd,
    config.perPayeeCap,
    config.payees,
    config.reserveBps,
    mCredential(config.reserveCredential.hash, config.reserveCredential.kind === "script"),
    mCredential(config.receiptCredential.hash, config.receiptCredential.kind === "script"),
    config.receiptLovelace,
    denominationData(config.denomination),
    config.feeCap,
    mCredential(config.recoveryCredential.hash, config.recoveryCredential.kind === "script"),
  ]);
}

/** Encode a Disburse action containing the batch. */
export function encodeDisburseAction(
  disbursement: ReturnType<typeof encodeDisbursementRedeemer>,
) {
  return mConStr(0, [disbursement]);
}

/** Encode the Close action. */
export function encodeCloseAction() {
  return mConStr(1, []);
}

/** Encode the disbursement redeemer exactly as the Aiken type declares it. */
export function encodeDisbursementRedeemer(input: {
  entries: { payee: string; amount: bigint; reference: string }[];
  manifestHash: string;
  purposeId: string;
  batchReference: string;
}) {
  return mConStr(0, [
    input.entries.map((entry) =>
      mConStr(0, [entry.payee, entry.amount, entry.reference]),
    ),
    input.manifestHash,
    input.purposeId,
    input.batchReference,
  ]);
}

/** Encode the audit receipt datum exactly as the Aiken type declares it. */
export function encodeReceiptDatum(input: {
  programId: string;
  purposeId: string;
  template: string;
  manifestHash: string;
  batchReference: string;
  gross: bigint;
  reserve: bigint;
  net: bigint;
  entryCount: number;
  signerCount: number;
  periodStart: number;
  periodEnd: number;
  denomination: Denomination;
}) {
  return mConStr(0, [
    input.programId,
    input.purposeId,
    input.template,
    input.manifestHash,
    input.batchReference,
    input.gross,
    input.reserve,
    input.net,
    input.entryCount,
    input.signerCount,
    input.periodStart,
    input.periodEnd,
    denominationData(input.denomination),
  ]);
}

/** Decode an inline treasury datum from a script UTxO. */
export function decodeTreasuryDatum(
  plutusData: string,
  lovelace = 0n,
  assetAmount = 0n,
): TreasuryState {
  const decoded = deserializeDatum(plutusData) as {
    fields?: unknown[];
  };
  const fields = decoded.fields ?? [];
  if (fields.length < 18) {
    throw new Error(`Not a Tabularius treasury datum (${fields.length} fields)`);
  }
  return {
    programId: text(fields[0]),
    purposeId: text(fields[1]),
    template: text(fields[2]),
    council: list(fields[3]).map((v) => bytes(v)),
    threshold: Number(integer(fields[4])),
    budget: integer(fields[5]),
    spent: integer(fields[6]),
    periodStart: Number(integer(fields[7])),
    periodEnd: Number(integer(fields[8])),
    perPayeeCap: integer(fields[9]),
    payees: list(fields[10]).map((v) => bytes(v)),
    reserveBps: Number(integer(fields[11])),
    reserveCredential: credentialOf(fields[12]),
    receiptCredential: credentialOf(fields[13]),
    receiptLovelace: integer(fields[14]),
    denomination: denominationOf(fields[15]),
    feeCap: integer(fields[16]),
    recoveryCredential: credentialOf(fields[17]),
    lovelace,
    assetAmount,
  };
}


/** A decoded audit receipt datum. */
export type ReceiptState = {
  programId: string;
  purposeId: string;
  template: string;
  manifestHash: string;
  batchReference: string;
  gross: bigint;
  reserve: bigint;
  net: bigint;
  entryCount: number;
  signerCount: number;
  periodStart: number;
  periodEnd: number;
  denomination: Denomination;
};

/** Decode an inline audit receipt datum from a receipt UTxO. */
export function decodeReceiptDatum(plutusData: string): ReceiptState {
  const decoded = deserializeDatum(plutusData) as { fields?: unknown[] };
  const fields = decoded.fields ?? [];
  if (fields.length < 13) {
    throw new Error(`Not a Tabularius receipt datum (${fields.length} fields)`);
  }
  return {
    programId: text(fields[0]),
    purposeId: text(fields[1]),
    template: text(fields[2]),
    // A digest, not text: keep the bytes as hex.
    manifestHash: bytes(fields[3]),
    batchReference: text(fields[4]),
    gross: integer(fields[5]),
    reserve: integer(fields[6]),
    net: integer(fields[7]),
    entryCount: Number(integer(fields[8])),
    signerCount: Number(integer(fields[9])),
    periodStart: Number(integer(fields[10])),
    periodEnd: Number(integer(fields[11])),
    denomination: denominationOf(fields[12]),
  };
}

export class TreasuryContract {
  private readonly provider: TreasuryProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly spendCompiledCode: string;
  private readonly settings: SettingsRef;
  private readonly skipEvaluation: boolean;
  readonly address: string;

  constructor(input: {
    provider: TreasuryProvider;
    network: NetworkInput;
    wallet: TxWallet;
    /** The Settings deployment this treasury is bound to. */
    settings: SettingsRef;
    /** Debugging: skip local script evaluation so a build still returns. */
    skipEvaluation?: boolean;
  }) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.skipEvaluation = input.skipEvaluation === true;
    this.settings = input.settings;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
      ...(input.skipEvaluation ? { evaluator: null as never } : {}),
    });
    this.spendCompiledCode = applyParamsToScript(
      getTreasuryValidators().spend,
      [input.settings.policyId, input.settings.tokenName],
    );
    this.address = this.builder.scriptAddress({
      code: this.spendCompiledCode,
      version: "V3",
    });
  }

  /** Derive the treasury script and address without a wallet or network call. */
  getScripts(): TreasuryScripts {
    return { spendScript: this.spendCompiledCode, address: this.address };
  }

  /** Normalise a user-supplied config into the datum the validator checks. */
  private normalise(config: TreasuryConfig) {
    if (config.threshold < 1 || config.threshold > config.council.length) {
      throw new Error("threshold must be between 1 and the number of council members");
    }
    if (config.reserveBps < 0 || config.reserveBps > 10_000) {
      throw new Error("reserveBps must be between 0 and 10000");
    }
    if (config.periodStart >= config.periodEnd) {
      throw new Error("periodStart must be before periodEnd");
    }
    if (config.budget <= 0n || config.perPayeeCap <= 0n) {
      throw new Error("budget and perPayeeCap must be positive");
    }
    const council = [...new Set(config.council.map(paymentKeyHash))];
    if (council.length !== config.council.length) {
      throw new Error("council contains duplicate key hashes");
    }
    const payees = [...new Set(config.payees.map(paymentKeyHash))];
    if (payees.length !== config.payees.length) {
      throw new Error("payees contains duplicate key hashes");
    }
    const denomination = config.denomination ?? ADA;
    if (denomination.kind === "asset") {
      if (!/^[0-9a-fA-F]{56}$/.test(denomination.policyId)) {
        throw new Error("asset policyId must be 28 bytes of hex");
      }
      if (!/^[0-9a-fA-F]*$/.test(denomination.assetName)) {
        throw new Error("asset assetName must be hex");
      }
    }
    const receiptLovelace = config.receiptLovelace ?? DEFAULT_RECEIPT_LOVELACE;
    const feeCap = config.feeCap ?? 5_000_000n;
    if (feeCap < 0n) throw new Error("feeCap must not be negative");
    const reserveCredential = addressCredential(config.reserveAddress);
    const receiptCredential = addressCredential(config.receiptAddress);
    const recoveryCredential = addressCredential(
      config.recoveryAddress ?? config.reserveAddress,
    );
    if (
      reserveCredential.kind === receiptCredential.kind &&
      reserveCredential.hash === receiptCredential.hash
    ) {
      throw new Error("reserveAddress and receiptAddress must be different");
    }
    if (
      reserveCredential.kind === "key" &&
      payees.includes(reserveCredential.hash)
    ) {
      throw new Error("the reserve address cannot also be a payee");
    }
    if (
      receiptCredential.kind === "key" &&
      payees.includes(receiptCredential.hash)
    ) {
      throw new Error("the receipt address cannot also be a payee");
    }
    if (receiptLovelace <= 0n) {
      throw new Error("receiptLovelace must be positive");
    }
    const funding =
      config.funding ??
      (denomination.kind === "ada" ? config.budget : DEFAULT_ASSET_ADA_BUFFER);
    const assetFunding =
      denomination.kind === "ada"
        ? 0n
        : config.assetFunding ?? config.budget;
    if (denomination.kind === "ada") {
      if (funding < config.budget) {
        throw new Error("funding must be at least the treasury budget");
      }
      if (funding <= config.budget && config.budget < receiptLovelace + DEFAULT_FEE) {
        throw new Error("budget must leave room for a receipt output and a fee");
      }
    } else {
      if (assetFunding < config.budget) {
        throw new Error("assetFunding must be at least the treasury budget");
      }
      const minimumAda =
        receiptLovelace +
        DEFAULT_FEE +
        DEFAULT_ASSET_MIN_OUTPUT * 2n +
        DEFAULT_MIN_CHANGE;
      if (funding < minimumAda) {
        throw new Error(
          `funding must cover at least ${minimumAda} lovelace of fee/min-UTxO`,
        );
      }
    }
    return {
      council,
      payees,
      receiptLovelace,
      funding,
      assetFunding,
      denomination,
      reserveCredential,
      receiptCredential,
      recoveryCredential,
      feeCap,
    };
  }

  /** Lock a new treasury UTxO with its policy datum. Returns an unsigned tx. */
  createTreasury = async (config: TreasuryConfig): Promise<BuiltTx> => {
    const normalised = this.normalise(config);
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const datum = encodeTreasuryDatum({
      programId: config.programId,
      purposeId: config.purposeId,
      template: config.template,
      council: normalised.council,
      threshold: config.threshold,
      budget: config.budget,
      spent: config.spent ?? 0n,
      periodStart: config.periodStart,
      periodEnd: config.periodEnd,
      perPayeeCap: config.perPayeeCap,
      payees: normalised.payees,
      reserveBps: config.reserveBps,
      reserveCredential: normalised.reserveCredential,
      receiptCredential: normalised.receiptCredential,
      receiptLovelace: normalised.receiptLovelace,
      denomination: normalised.denomination,
      feeCap: normalised.feeCap,
      recoveryCredential: normalised.recoveryCredential,
    });

    return this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "funding" }),
        output({
          address: this.address,
          value: {
            lovelace: normalised.funding,
            ...(normalised.denomination.kind === "asset"
              ? {
                  [denominationUnit(normalised.denomination)]:
                    normalised.assetFunding,
                }
              : {}),
          },
          datum: { type: "inline", data: datum },
          label: "treasury",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** Check a batch against the policy before asking the chain to do it. */
  preflight(state: TreasuryState, options: DisburseOptions) {
    const reasons: string[] = [];
    if (options.entries.length === 0) reasons.push("the batch has no entries");
    if (!options.manifestHash.trim()) reasons.push("the manifest hash is empty");
    if (!options.batchReference.trim()) reasons.push("the batch reference is empty");

    const seen = new Set<string>();
    let gross = 0n;
    for (const entry of options.entries) {
      const payee = paymentKeyHash(entry.address);
      if (seen.has(payee)) reasons.push(`duplicate payee ${payee.slice(0, 12)}…`);
      seen.add(payee);
      if (entry.amount <= 0n) reasons.push(`non-positive amount for ${payee.slice(0, 12)}…`);
      if (entry.amount > state.perPayeeCap) {
        reasons.push(`amount over the per-payee cap for ${payee.slice(0, 12)}…`);
      }
      if (!state.payees.includes(payee)) {
        reasons.push(`${payee.slice(0, 12)}… is not on the allowlist`);
      }
      gross += entry.amount;
    }
    if (state.spent + gross > state.budget) reasons.push("batch exceeds the remaining budget");
    if (!Number.isFinite(options.validFrom ?? state.periodStart)) {
      reasons.push("invalid validity start");
    }
    const signerCount = options.signerCount ?? state.threshold;
    if (signerCount < state.threshold) reasons.push("not enough signers for the threshold");

    return {
      ok: reasons.length === 0,
      reasons,
      gross,
      reserve: options.entries.reduce(
        (sum, e) => sum + reserveFor(e.amount, state.reserveBps),
        0n,
      ),
      net: options.entries.reduce(
        (sum, e) => sum + netFor(e.amount, state.reserveBps),
        0n,
      ),
    };
  }

  /**
   * Build a disbursement: pay every entry net, move the reserve, write the
   * audit receipt, and return the updated treasury with `spent` advanced.
   */
  disburse = async (
    treasuryUtxo: UTxO,
    options: DisburseOptions,
  ): Promise<BuiltTx> => {
    if (!treasuryUtxo.output.plutusData) {
      throw new Error("The treasury UTxO has no inline datum");
    }
    if (!options.settingsUtxo.output.plutusData) {
      throw new Error("The Settings UTxO has no inline datum");
    }
    const settingsState = decodeSettings(options.settingsUtxo.output.plutusData).state;
    if (settingsState.paused) {
      throw new Error("The protocol is paused; unpause Settings before a release");
    }

    const state = decodeTreasuryDatum(
      treasuryUtxo.output.plutusData,
      lovelaceOf(treasuryUtxo),
    );
    const check = this.preflight(state, options);
    if (!check.ok) {
      throw new Error(`Disbursement rejected by the policy: ${check.reasons.join("; ")}`);
    }

    const reserveCredential = addressCredential(options.reserveAddress);
    if (
      reserveCredential.kind !== state.reserveCredential.kind ||
      reserveCredential.hash !== state.reserveCredential.hash
    ) {
      throw new Error("reserveAddress does not match the treasury datum");
    }
    const receiptCredential = addressCredential(options.receiptAddress);
    if (
      receiptCredential.kind !== state.receiptCredential.kind ||
      receiptCredential.hash !== state.receiptCredential.hash
    ) {
      throw new Error("receiptAddress does not match the treasury datum");
    }

    const receiptLovelace = options.receiptLovelace ?? state.receiptLovelace;
    const fee = options.fee ?? DEFAULT_FEE;
    if (fee > state.feeCap) {
      throw new Error(`Fee ${fee} exceeds the treasury fee cap ${state.feeCap}`);
    }
    const minChange = options.minChange ?? DEFAULT_MIN_CHANGE;
    const minOutputAda = options.minOutputLovelace ?? DEFAULT_ASSET_MIN_OUTPUT;
    const treasuryLovelace = lovelaceOf(treasuryUtxo);
    const treasuryAsset = assetAmountOf(treasuryUtxo, state.denomination);
    const native = state.denomination.kind === "asset";
    const reserveOutputCount = check.reserve > 0n ? 1n : 0n;
    const minAdaOutputs = native
      ? minOutputAda * (BigInt(options.entries.length) + reserveOutputCount)
      : 0n;
    const changeLovelace = native
      ? treasuryLovelace - minAdaOutputs - receiptLovelace - fee
      : treasuryLovelace - check.net - check.reserve - receiptLovelace - fee;
    const changeAsset = native
      ? treasuryAsset - check.net - check.reserve
      : 0n;
    if (changeLovelace < minChange) {
      throw new Error(
        `Treasury would be left with ${changeLovelace} lovelace; keep at least ${minChange}. ` +
          "Fund the treasury with more ADA or reduce the batch.",
      );
    }
    if (changeAsset < 0n) {
      throw new Error(
        "The treasury does not hold enough of its denomination for this batch",
      );
    }

    const entries = options.entries.map((entry) => ({
      payee: paymentKeyHash(entry.address),
      amount: entry.amount,
      reference: entry.reference,
    }));
    const signerCount = options.signerCount ?? state.threshold;
    const validFrom = options.validFrom ?? state.periodStart;
    const validTo = options.validTo ?? state.periodEnd;

    const redeemer = encodeDisburseAction(
      encodeDisbursementRedeemer({
        entries,
        manifestHash: options.manifestHash,
        purposeId: state.purposeId,
        batchReference: options.batchReference,
      }),
    );
    const receipt = encodeReceiptDatum({
      programId: state.programId,
      purposeId: state.purposeId,
      template: state.template,
      manifestHash: options.manifestHash,
      batchReference: options.batchReference,
      gross: check.gross,
      reserve: check.reserve,
      net: check.net,
      entryCount: options.entries.length,
      signerCount,
      periodStart: state.periodStart,
      periodEnd: state.periodEnd,
      denomination: state.denomination,
    });
    const nextTreasury = encodeTreasuryDatum({
      ...state,
      spent: state.spent + check.gross,
    });

    const actions: TxPart[] = [
      referenceInput({ utxo: options.settingsUtxo }),
      spend.plutus({
        utxo: treasuryUtxo,
        script: { code: this.spendCompiledCode, version: "V3" },
        redeemer: {
          data: redeemer,
          ...(this.skipEvaluation
            ? { exUnits: { mem: 10_000_000, steps: 10_000_000_000 } }
            : {}),
        },
        label: "treasury",
      }),
      ...options.entries.map((entry) =>
        output({
          address: entry.address,
          value: {
            lovelace: native
              ? minOutputAda
              : netFor(entry.amount, state.reserveBps),
            ...(native
              ? {
                  [denominationUnit(state.denomination)]: netFor(
                    entry.amount,
                    state.reserveBps,
                  ),
                }
              : {}),
          },
          label: `pay:${entry.reference}`,
        }),
      ),
      ...(check.reserve > 0n
        ? [
            output({
              address: options.reserveAddress,
              value: {
                lovelace: native ? minOutputAda : check.reserve,
                ...(native
                  ? {
                      [denominationUnit(state.denomination)]: check.reserve,
                    }
                  : {}),
              },
              label: "reserve",
            }),
          ]
        : []),
      output({
        address: options.receiptAddress,
        value: { lovelace: receiptLovelace },
        datum: { type: "inline", data: receipt },
        label: "receipt",
      }),
      output({
        address: this.address,
        value: {
          lovelace: changeLovelace,
          ...(native
            ? { [denominationUnit(state.denomination)]: changeAsset }
            : {}),
        },
        datum: { type: "inline", data: nextTreasury },
        label: "treasury-change",
      }),
    ];

    if (validFrom >= validTo) {
      throw new Error("validFrom must be before validTo");
    }
    for (const signer of options.signers ?? []) {
      actions.push(guard.pubKey({ keyHash: paymentKeyHash(signer) }));
    }
    actions.push(validity({ from: validFrom, until: validTo }));

    return this.builder.build(actions, { payer: this.wallet, fee });
  };

  /**
   * Find a treasury UTxO by its exact transaction, never by "first datum".
   * A transaction can also contain a receipt output, which is not a treasury.
   */
  getTreasuryUtxo = async (
    txHash: string,
    outputIndex?: number,
  ): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    const candidates = utxos.filter(
      (u) =>
        u.output.address === this.address &&
        u.output.plutusData !== undefined,
    );
    if (outputIndex !== undefined) {
      return candidates.find((u) => u.input.outputIndex === outputIndex);
    }
    if (candidates.length > 1) {
      throw new Error(
        `Transaction ${txHash} has ${candidates.length} treasury outputs; pass treasuryOutputIndex`,
      );
    }
    return candidates[0];
  };

  /**
   * Council-only recovery: send the entire remaining treasury value to the
   * recovery credential. Allowed after the release period or once the budget
   * is exhausted; deliberately works while Settings is paused.
   */
  close = async (
    treasuryUtxo: UTxO,
    options: {
      recoveryAddress: string;
      signers?: string[];
      validFrom?: number;
      validTo?: number;
      fee?: bigint;
    },
  ): Promise<BuiltTx> => {
    if (!treasuryUtxo.output.plutusData) {
      throw new Error("The treasury UTxO has no inline datum");
    }
    const state = decodeTreasuryDatum(
      treasuryUtxo.output.plutusData,
      lovelaceOf(treasuryUtxo),
    );
    const recoveryCredential = addressCredential(options.recoveryAddress);
    if (
      recoveryCredential.kind !== state.recoveryCredential.kind ||
      recoveryCredential.hash !== state.recoveryCredential.hash
    ) {
      throw new Error("recoveryAddress does not match the treasury datum");
    }
    const fee = options.fee ?? DEFAULT_FEE;
    if (fee > state.feeCap) {
      throw new Error(`Fee ${fee} exceeds the treasury fee cap ${state.feeCap}`);
    }
    const value: Record<string, bigint> = {};
    for (const asset of treasuryUtxo.output.amount) {
      value[asset.unit] = BigInt(asset.quantity);
    }
    value.lovelace = (value.lovelace ?? 0n) - fee;
    let validFrom = options.validFrom;
    let validTo = options.validTo;
    if (validFrom === undefined || validTo === undefined) {
      try {
        const block = await this.provider.get("blocks/latest");
        const chainMs = Number(block?.time) * 1000;
        validFrom ??= Number.isFinite(chainMs) ? chainMs : Date.now();
      } catch {
        validFrom ??= Date.now();
      }
      validTo ??= validFrom + 3_600_000;
    }
    if (validFrom >= validTo) throw new Error("validFrom must be before validTo");
    const actions: TxPart[] = [
      spend.plutus({
        utxo: treasuryUtxo,
        script: { code: this.spendCompiledCode, version: "V3" },
        redeemer: { data: encodeCloseAction() },
        label: "treasury-close",
      }),
      output({
        address: options.recoveryAddress,
        value,
        label: "recovery",
      }),
      validity({ from: validFrom, until: validTo }),
    ];
    for (const signer of options.signers ?? []) {
      actions.push(guard.pubKey({ keyHash: paymentKeyHash(signer) }));
    }
    return this.builder.build(actions, { payer: this.wallet, fee });
  };

  /** Read every treasury UTxO at the script address. */
  listTreasuries = async (address = this.address): Promise<TreasuryState[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(address);
    return utxos
      .filter((u) => u.output.plutusData !== undefined)
      .map((u) => {
        const base = decodeTreasuryDatum(
          u.output.plutusData!,
          lovelaceOf(u),
        );
        return decodeTreasuryDatum(
          u.output.plutusData!,
          lovelaceOf(u),
          assetAmountOf(u, base.denomination),
        );
      });
  };
}
