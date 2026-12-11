import { deserializeDatum } from "@meshsdk/core";

// Vercel serverless mirror of frontend/server.mjs. It keeps the Blockfrost key
// server-side; the browser only sees the decoded treasury/receipt state.

const BLOCKFROST_KEY = (process.env.BLOCKFROST_KEY ?? "").trim();
const BLOCKFROST_URL = (
  process.env.BLOCKFROST_URL ?? "https://cardano-preprod.blockfrost.io/api/v0"
).replace(/\/$/, "");
const TREASURY_ADDRESS = (process.env.TREASURY_ADDRESS ?? "").trim();
const SETTINGS_ADDRESS = (process.env.SETTINGS_ADDRESS ?? "").trim();
const RECEIPT_ADDRESSES = (process.env.RECEIPT_ADDRESSES ?? "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);
const CONFIGURED = Boolean(BLOCKFROST_KEY || process.env.BLOCKFROST_URL);

function bytes(value) {
  if (typeof value === "string") return value;
  if (value && typeof value.bytes === "string") return value.bytes;
  throw new Error("Expected bytes");
}
function integer(value) {
  if (typeof value === "bigint") return value;
  if (value && typeof value.int === "bigint") return value.int;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error("Expected integer");
}
function list(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.list)) return value.list;
  throw new Error("Expected list");
}
function text(value) {
  const raw = bytes(value);
  try {
    const arr = raw.match(/.{2}/g)?.map((b) => parseInt(b, 16)) ?? [];
    return new TextDecoder().decode(new Uint8Array(arr));
  } catch {
    return raw;
  }
}
function credentialOf(value) {
  const constructor = Number(value?.constructor ?? 0);
  const fields = value?.fields ?? [];
  return { kind: constructor === 1 ? "script" : "key", hash: bytes(fields[0]) };
}
function denominationOf(value) {
  const constructor = Number(value?.constructor ?? 0);
  const fields = value?.fields ?? [];
  if (constructor === 0) return { kind: "ada" };
  return {
    kind: "asset",
    policyId: bytes(fields[0]),
    assetName: bytes(fields[1]),
  };
}
function decodeTreasury(plutusData, lovelace, assetAmount) {
  const fields = deserializeDatum(plutusData)?.fields ?? [];
  if (fields.length < 18) throw new Error("Not a treasury datum");
  return {
    programId: text(fields[0]),
    purposeId: text(fields[1]),
    template: text(fields[2]),
    council: list(fields[3]).map(bytes),
    threshold: Number(integer(fields[4])),
    budget: integer(fields[5]),
    spent: integer(fields[6]),
    periodStart: Number(integer(fields[7])),
    periodEnd: Number(integer(fields[8])),
    perPayeeCap: integer(fields[9]),
    payees: list(fields[10]).map(bytes),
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
function decodeReceipt(plutusData) {
  const fields = deserializeDatum(plutusData)?.fields ?? [];
  if (fields.length < 13) throw new Error("Not a receipt datum");
  return {
    programId: text(fields[0]),
    purposeId: text(fields[1]),
    template: text(fields[2]),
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
function decodeSettings(plutusData) {
  const fields = deserializeDatum(plutusData)?.fields ?? [];
  const current = fields[0];
  const paused = Number(current?.fields?.[0]?.constructor ?? 0) === 1;
  const next = fields[1];
  const nextApply = fields[2];
  const pending =
    Number(next?.constructor ?? 1) === 0
      ? {
          paused: Number(next?.fields?.[0]?.fields?.[0]?.constructor ?? 0) === 1,
          applyAfter: Number(integer(nextApply?.fields?.[0])),
        }
      : null;
  return { paused, pending };
}

async function blockfrost(path) {
  const response = await fetch(`${BLOCKFROST_URL}${path}`, {
    headers: BLOCKFROST_KEY ? { project_id: BLOCKFROST_KEY } : {},
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Blockfrost ${path}: HTTP ${response.status}`);
  return response.json();
}
function lovelaceOf(utxo) {
  const entry = (utxo.amount ?? []).find((a) => a.unit === "lovelace");
  return BigInt(entry?.quantity ?? 0);
}
function safeTreasury(utxo) {
  const lovelace = lovelaceOf(utxo);
  const base = {
    txHash: utxo.tx_hash,
    outputIndex: utxo.output_index,
    lovelace,
    datumHash: utxo.data_hash ?? null,
    decoded: null,
  };
  if (!utxo.inline_datum) return base;
  try {
    const first = decodeTreasury(utxo.inline_datum, lovelace, lovelace);
    const unit =
      first.denomination.kind === "ada"
        ? "lovelace"
        : first.denomination.policyId + first.denomination.assetName;
    const assetAmount =
      first.denomination.kind === "ada"
        ? lovelace
        : BigInt((utxo.amount ?? []).find((a) => a.unit === unit)?.quantity ?? 0);
    return {
      ...base,
      decoded: decodeTreasury(utxo.inline_datum, lovelace, assetAmount),
    };
  } catch {
    return base;
  }
}
function safeReceipt(utxo) {
  const base = {
    txHash: utxo.tx_hash,
    outputIndex: utxo.output_index,
    lovelace: lovelaceOf(utxo),
    decoded: null,
  };
  if (!utxo.inline_datum) return base;
  try {
    return { ...base, decoded: decodeReceipt(utxo.inline_datum) };
  } catch {
    return base;
  }
}

async function adaPrice() {
  try {
    const response = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=cardano&vs_currencies=usd",
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) return null;
    const data = await response.json();
    const usd = Number(data.cardano?.usd);
    if (!Number.isFinite(usd) || usd <= 0) return null;
    return {
      unit: "lovelace",
      usd,
      source: "coingecko",
      symbol: "ADA",
      decimals: 6,
      fetchedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

async function liveState() {
  if (!CONFIGURED) {
    return { configured: false, reason: "Set BLOCKFROST_KEY in Vercel environment" };
  }
  if (!TREASURY_ADDRESS && !SETTINGS_ADDRESS) {
    return { configured: false, reason: "Set TREASURY_ADDRESS and SETTINGS_ADDRESS" };
  }
  const out = {
    configured: true,
    network: "preprod",
    treasuryAddress: TREASURY_ADDRESS || null,
    settingsAddress: SETTINGS_ADDRESS || null,
    settings: null,
    treasuries: [],
    receipts: [],
    errors: [],
  };
  if (SETTINGS_ADDRESS) {
    try {
      const utxos = await blockfrost(`/addresses/${SETTINGS_ADDRESS}/utxos`);
      const utxo = utxos.find((u) => u.inline_datum);
      if (utxo) out.settings = { txHash: utxo.tx_hash, ...decodeSettings(utxo.inline_datum) };
    } catch (err) {
      out.errors.push(`settings: ${err.message}`);
    }
  }
  if (TREASURY_ADDRESS) {
    try {
      const utxos = await blockfrost(`/addresses/${TREASURY_ADDRESS}/utxos`);
      out.treasuries = utxos.filter((u) => u.inline_datum).map(safeTreasury);
      const price = await adaPrice();
      for (const treasury of out.treasuries) {
        if (treasury.decoded?.denomination?.kind === "ada") treasury.price = price;
      }
    } catch (err) {
      out.errors.push(`treasury: ${err.message}`);
    }
  }
  for (const address of RECEIPT_ADDRESSES) {
    try {
      const utxos = await blockfrost(`/addresses/${address}/utxos`);
      out.receipts.push(...utxos.filter((u) => u.inline_datum).map(safeReceipt));
    } catch (err) {
      out.errors.push(`receipt: ${err.message}`);
    }
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const state = await liveState();
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json(
      JSON.parse(JSON.stringify(state, (_, value) =>
        typeof value === "bigint" ? value.toString() : value,
      )),
    );
  } catch (err) {
    return res.status(502).json({ configured: true, error: err.message });
  }
}
