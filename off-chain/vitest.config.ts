import { defineConfig } from "vitest/config";

// The two Yaci integration files both fund throwaway wallets from the same
// devnet faucet. Running them in parallel makes one top-up lose the race and
// surface as a misleading "Topup failed", so integration files run one at a
// time; the pure unit files are fast enough that this costs almost nothing.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
