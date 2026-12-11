import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  canonicalManifest,
  makeManifest,
  manifestHash,
  verifyManifest,
} from "./manifest.js";

const entries = [
  { address: "addr_test1payeeone", amount: "2000000", reference: "INV-1" },
  { address: "addr_test1payeetwo", amount: 1_500_000n, reference: "INV-2" },
];

const build = () =>
  makeManifest({
    batchReference: "2026-12",
    treasuryTxHash: "b".repeat(64),
    entries,
  });

describe("canonical disbursement manifest", () => {
  it("serialises with a fixed key order and decimal strings", () => {
    expect(canonicalManifest(build())).toBe(
      `{"schema":"tabularius.batch/v1","batchReference":"2026-12","treasuryTxHash":"${"b".repeat(64)}","entries":[{"address":"addr_test1payeeone","amount":"2000000","reference":"INV-1"},{"address":"addr_test1payeetwo","amount":"1500000","reference":"INV-2"}]}`,
    );
  });

  it("normalises bigint and string amounts into the same manifest", () => {
    const asStrings = makeManifest({
      batchReference: "2026-12",
      treasuryTxHash: "b".repeat(64),
      entries: entries.map((e) => ({ ...e, amount: String(e.amount) })),
    });
    expect(canonicalManifest(asStrings)).toBe(canonicalManifest(build()));
    expect(manifestHash(asStrings)).toBe(manifestHash(build()));
  });

  it("hashes the exact canonical bytes with SHA-256", () => {
    const expected = createHash("sha256")
      .update(canonicalManifest(build()), "utf8")
      .digest("hex");
    expect(manifestHash(build())).toBe(expected);
    expect(manifestHash(build())).toMatch(/^[0-9a-f]{64}$/);
  });

  it("detects a changed payout amount", () => {
    const original = manifestHash(build());
    const tampered = {
      ...build(),
      entries: [
        { ...build().entries[0]!, amount: "2000001" },
        build().entries[1]!,
      ],
    };
    expect(manifestHash(tampered)).not.toBe(original);
  });

  it("verifies a published manifest against the receipt hash", () => {
    const manifest = build();
    expect(verifyManifest(manifest, manifestHash(manifest))).toBe(true);
    expect(verifyManifest(manifest, "0".repeat(64))).toBe(false);
  });

  it("rejects non-decimal amounts", () => {
    expect(() =>
      makeManifest({
        batchReference: "x",
        treasuryTxHash: "b".repeat(64),
        entries: [{ address: "a", amount: "1.5", reference: "r" }],
      }),
    ).toThrow();
  });
});
