import type { Denomination } from "./treasury.js";

function unitFor(denomination: Denomination): string {
  return denomination.kind === "ada"
    ? "lovelace"
    : denomination.policyId + denomination.assetName;
}

// Indicative pricing for the UI and receipts. The treasury policy never reads
// these numbers: amounts are enforced in the denomination's own units. Prices
// are display-only, sourced from GeckoTerminal's Cardano pools (native assets)
// and CoinGecko (ADA), with a short cache so a dashboard does not hammer them.

export type PriceQuote = {
  unit: string;
  usd: number;
  source: "geckoterminal" | "coingecko";
  pool?: string;
  liquidityUsd?: number;
  /** Whole-token metadata for display, from GeckoTerminal. */
  symbol: string;
  decimals: number;
  fetchedAt: number;
};

type CacheEntry = { quote: PriceQuote | null; expires: number };
const CACHE = new Map<string, CacheEntry>();
const TTL_MS = 60_000;

const GT = "https://api.geckoterminal.com/api/v2";
const CG = "https://api.coingecko.com/api/v3";

async function json(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function number(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function adaPrice(fetchImpl: typeof fetch): Promise<PriceQuote | null> {
  try {
    const data = (await json(
      `${CG}/simple/price?ids=cardano&vs_currencies=usd`,
      fetchImpl,
    )) as { cardano?: { usd?: unknown } };
    const usd = number(data.cardano?.usd);
    if (usd === null) return null;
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

async function cardanoAssetPrice(
  denomination: Extract<Denomination, { kind: "asset" }>,
  fetchImpl: typeof fetch,
): Promise<PriceQuote | null> {
  const unit = unitFor(denomination);
  // The path uses the raw policy+name; relationships use the `cardano_` prefix.
  const tokenAddress = `${denomination.policyId}${denomination.assetName}`.toLowerCase();
  const tokenId = `cardano_${tokenAddress}`;
  try {
    let infoAttributes: {
      symbol?: string;
      decimals?: unknown;
      price_usd?: unknown;
    } = {};
    try {
      const info = (await json(
        `${GT}/networks/cardano/tokens/${tokenAddress}`,
        fetchImpl,
      )) as {
        data?: {
          attributes?: {
            symbol?: string;
            decimals?: unknown;
            price_usd?: unknown;
          };
        };
      };
      infoAttributes = info.data?.attributes ?? {};
    } catch {
      // Metadata is optional; the pool price can still be used.
    }
    const symbol = String(infoAttributes.symbol ?? tokenAddress.slice(56));
    const decimals = Number(infoAttributes.decimals ?? -1);
    const infoPrice = number(infoAttributes.price_usd);
    if (!Number.isInteger(decimals) || decimals < 0) return null;
    const payload = (await json(
      `${GT}/networks/cardano/tokens/${tokenAddress}/pools?page=1`,
      fetchImpl,
    )) as {
      data?: {
        id?: string;
        attributes?: Record<string, unknown>;
        relationships?: {
          base_token?: { data?: { id?: string } };
          quote_token?: { data?: { id?: string } };
        };
      }[];
    };
    const pools = payload.data ?? [];
    let best: {
      usd: number;
      pool: string;
      liquidityUsd: number;
    } | null = null;
    for (const pool of pools) {
      const attributes = pool.attributes ?? {};
      const baseId = pool.relationships?.base_token?.data?.id ?? "";
      const quoteId = pool.relationships?.quote_token?.data?.id ?? "";
      const price =
        baseId.toLowerCase() === tokenId
          ? number(attributes.base_token_price_usd)
          : quoteId.toLowerCase() === tokenId
            ? number(attributes.quote_token_price_usd)
            : null;
      if (price === null) continue;
      const liquidity = number(attributes.reserve_in_usd) ?? 0;
      if (best === null || liquidity > best.liquidityUsd) {
        best = {
          usd: price,
          pool: String(attributes.name ?? pool.id ?? ""),
          liquidityUsd: liquidity,
        };
      }
    }
    if (best === null) {
      if (infoPrice === null) return null;
      return {
        unit,
        usd: infoPrice,
        source: "geckoterminal",
        symbol,
        decimals,
        fetchedAt: Date.now(),
      };
    }
    return {
      unit,
      usd: best.usd,
      source: "geckoterminal",
      pool: best.pool,
      liquidityUsd: best.liquidityUsd,
      symbol,
      decimals,
      fetchedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

/** Indicative USD price for a treasury denomination, or null if unavailable. */
export async function priceFor(
  denomination: Denomination,
  fetchImpl: typeof fetch = fetch,
): Promise<PriceQuote | null> {
  const key = unitFor(denomination);
  const cached = CACHE.get(key);
  if (cached && cached.expires > Date.now()) return cached.quote;
  const quote =
    denomination.kind === "ada"
      ? await adaPrice(fetchImpl)
      : await cardanoAssetPrice(denomination, fetchImpl);
  CACHE.set(key, { quote, expires: Date.now() + TTL_MS });
  return quote;
}
