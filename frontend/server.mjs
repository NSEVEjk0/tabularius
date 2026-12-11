import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  decodeReceiptDatum,
  decodeTreasuryDatum,
} from "../off-chain/dist/index.js";
import { decodeSettings, priceFor } from "../off-chain/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");

// Minimal .env reader: process env wins, then frontend/.env, then root .env.
for (const path of [resolve(projectRoot, ".env"), resolve(here, ".env")]) {
  if (!existsSync(path)) continue;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, "").trim();
    }
  }
}

const PORT = Number(process.env.PORT ?? 4175);
const BLOCKFROST_KEY = (process.env.BLOCKFROST_KEY ?? "").trim();
const BLOCKFROST_URL = (
  process.env.BLOCKFROST_URL ?? "https://cardano-preprod.blockfrost.io/api/v0"
).replace(/\/$/, "");
const BLOCKFROST_CONFIGURED = Boolean(BLOCKFROST_KEY || process.env.BLOCKFROST_URL);
const TREASURY_ADDRESS = (process.env.TREASURY_ADDRESS ?? "").trim();
const SETTINGS_ADDRESS = (process.env.SETTINGS_ADDRESS ?? "").trim();
const RECEIPT_ADDRESSES = (process.env.RECEIPT_ADDRESSES ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

async function blockfrost(path) {
  const response = await fetch(`${BLOCKFROST_URL}${path}`, {
    headers: BLOCKFROST_KEY ? { project_id: BLOCKFROST_KEY } : {},
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`Blockfrost ${path}: HTTP ${response.status}`);
  }
  return response.json();
}

function lovelaceOf(utxo) {
  const entry = (utxo.amount ?? []).find((a) => a.unit === "lovelace");
  return BigInt(entry?.quantity ?? 0);
}

function safeDecodeTreasury(utxo) {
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
    const first = decodeTreasuryDatum(utxo.inline_datum, lovelace);
    const unit =
      first.denomination.kind === "ada"
        ? "lovelace"
        : first.denomination.policyId + first.denomination.assetName;
    const assetAmount =
      first.denomination.kind === "ada"
        ? lovelace
        : BigInt(
            (utxo.amount ?? []).find((a) => a.unit === unit)?.quantity ?? 0,
          );
    return {
      ...base,
      decoded: decodeTreasuryDatum(utxo.inline_datum, lovelace, assetAmount),
    };
  } catch {
    return base;
  }
}

function safeDecodeReceipt(utxo) {
  const base = {
    txHash: utxo.tx_hash,
    outputIndex: utxo.output_index,
    lovelace: lovelaceOf(utxo),
    decoded: null,
  };
  if (!utxo.inline_datum) return base;
  try {
    return { ...base, decoded: decodeReceiptDatum(utxo.inline_datum) };
  } catch {
    return base;
  }
}

async function liveState() {
  if (!BLOCKFROST_CONFIGURED) {
    return {
      configured: false,
      reason: "Set BLOCKFROST_KEY or BLOCKFROST_URL in frontend/.env",
    };
  }
  if (!TREASURY_ADDRESS && !SETTINGS_ADDRESS) {
    return {
      configured: false,
      reason: "Set TREASURY_ADDRESS (and SETTINGS_ADDRESS) in frontend/.env",
    };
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
      if (utxo) {
        out.settings = { txHash: utxo.tx_hash, ...decodeSettings(utxo.inline_datum).state };
      }
    } catch (err) {
      out.errors.push(`settings: ${err.message}`);
    }
  }

  if (TREASURY_ADDRESS) {
    try {
      const utxos = await blockfrost(`/addresses/${TREASURY_ADDRESS}/utxos`);
      out.treasuries = utxos
        .filter((u) => u.inline_datum)
        .map(safeDecodeTreasury);
      await Promise.all(
        out.treasuries.map(async (treasury) => {
          if (treasury.decoded) {
            treasury.price = await priceFor(treasury.decoded.denomination);
          }
        }),
      );
    } catch (err) {
      out.errors.push(`treasury: ${err.message}`);
    }
  }

  for (const address of RECEIPT_ADDRESSES) {
    try {
      const utxos = await blockfrost(`/addresses/${address}/utxos`);
      out.receipts.push(
        ...utxos.filter((u) => u.inline_datum).map(safeDecodeReceipt),
      );
    } catch (err) {
      out.errors.push(`receipt ${address.slice(0, 12)}…: ${err.message}`);
    }
  }

  return out;
}

const PUBLIC_EXT = new Set([".html", ".css", ".js", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico"]);

async function serveStatic(pathname, response) {
  const clean = pathname === "/app" || pathname === "/app/" ? "/app.html" : pathname;
  const relative = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
  const segments = relative.split("/");
  if (
    segments.some((part) => part.startsWith(".")) ||
    relative.startsWith("api/") ||
    relative === "server.mjs" ||
    relative === "package.json" ||
    relative === "package-lock.json" ||
    relative === "vercel.json" ||
    relative === "README.md" ||
    !PUBLIC_EXT.has(extname(relative))
  ) {
    response.writeHead(404).end("Not found");
    return;
  }
  const full = normalize(join(here, relative));
  if (!full.startsWith(here)) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const info = await stat(full);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(full);
    response.writeHead(200, {
      "content-type": MIME[extname(full)] ?? "application/octet-stream",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https: data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
    });
    response.end(body);
  } catch {
    response.writeHead(404).end("Not found");
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (url.pathname === "/api/state") {
    try {
      const state = await liveState();
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(state, (_, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ));
    } catch (err) {
      response.writeHead(502, { "content-type": "application/json" });
      response.end(JSON.stringify({ configured: true, error: err.message }));
    }
    return;
  }
  await serveStatic(url.pathname, response);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Tabularius frontend: http://127.0.0.1:${PORT}`);
  console.log(
    BLOCKFROST_KEY && (TREASURY_ADDRESS || SETTINGS_ADDRESS)
      ? "Preprod mode."
      : "Demo mode (set BLOCKFROST_KEY and addresses in frontend/.env for chain data).",
  );
});
