// Canonical disbursement manifests.
//
// A treasury receipt is only audit evidence if anyone can recompute the hash it
// commits to. This module fixes one serialisation: a UTF-8 JSON object with a
// fixed key order, entries in payout order, and every amount as a decimal
// string (no floats, no thousands separators). The SHA-256 of that string is
// the `manifestHash` stored on-chain in the receipt datum.
//
// Verification recipe (no tooling required):
//
//   shasum -a 256 tabularius-manifest-<batch>.json
//
// The published file must contain exactly the canonical string below (no
// trailing newline), so the digest matches the on-chain receipt.

import { createHash } from "node:crypto";

export const MANIFEST_SCHEMA = "tabularius.batch/v1" as const;

export interface ManifestEntry {
  address: string;
  /** Base units (lovelace for ADA) as a decimal string. */
  amount: string;
  reference: string;
}

export interface BatchManifest {
  schema: typeof MANIFEST_SCHEMA;
  batchReference: string;
  treasuryTxHash: string;
  entries: ManifestEntry[];
}

/** Build the canonical manifest for a batch. Order is payout order. */
export function makeManifest(input: {
  batchReference: string;
  treasuryTxHash: string;
  entries: { address: string; amount: bigint | string; reference: string }[];
}): BatchManifest {
  const amount = (value: bigint | string): string => {
    const text = typeof value === "bigint" ? value.toString() : value.trim();
    if (!/^\d+$/.test(text)) {
      throw new Error(`Manifest amounts must be non-negative decimal strings: ${text}`);
    }
    return BigInt(text).toString();
  };
  return {
    schema: MANIFEST_SCHEMA,
    batchReference: input.batchReference,
    treasuryTxHash: input.treasuryTxHash,
    entries: input.entries.map((entry) => ({
      address: entry.address.trim(),
      amount: amount(entry.amount),
      reference: entry.reference,
    })),
  };
}

/**
 * The canonical serialisation. Fixed key order, compact JSON, no newline.
 * Changes here change every receipt hash — treat it as a wire format.
 */
export function canonicalManifest(manifest: BatchManifest): string {
  return JSON.stringify({
    schema: MANIFEST_SCHEMA,
    batchReference: manifest.batchReference,
    treasuryTxHash: manifest.treasuryTxHash,
    entries: manifest.entries.map((entry) => ({
      address: entry.address,
      amount: entry.amount,
      reference: entry.reference,
    })),
  });
}

/** SHA-256 (lowercase hex) of the canonical manifest. */
export function manifestHash(manifest: BatchManifest): string {
  return createHash("sha256").update(canonicalManifest(manifest), "utf8").digest("hex");
}

/** Recomputed digest from a manifest read back from a receipt file. */
export function verifyManifest(
  manifest: BatchManifest,
  expectedHash: string,
): boolean {
  return manifestHash(manifest) === expectedHash.trim().toLowerCase();
}
