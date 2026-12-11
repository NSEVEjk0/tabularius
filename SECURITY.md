# Security

## Trust boundary

The treasury validator is the only component that can move treasury funds. The
ContractsLibrary **Settings** instance is a guardrail, not a custodian:

- Settings can set `pause_protocol`. While paused, every release fails.
- Settings cannot redirect payouts, change the treasury datum, or spend the
  treasury UTxO.
- If the Settings UTxO is missing, malformed, or bound to the wrong policy, the
  treasury fails closed.
- The council threshold is checked with the library's pure
  `members_signed` predicate; no library code holds funds.

A bug in the Settings contract can therefore cause a denial of service (a
pause), not theft.

## ContractsLibrary is a preview

`contracts-library-aiken` and `@contracts-library/meshjs` are pinned to matching
pre-release versions. The library is not audited. The integration is kept
deliberately narrow:

- one settings value (`pause_protocol`);
- one pure M-of-N predicate;
- no library custody, upgrade, or migration path in the treasury flow.

Before production use, pin audited releases, review the Settings deployment key,
and put that key behind a multisig or DAO.

## Treasury assumptions

- A treasury has one denomination: ADA or one native asset. Native-asset
  treasuries also keep an ADA buffer for fees and minimum-UTxO outputs; the
  validator checks both accounting surfaces. A payout carrying any asset outside
  the treasury denomination is rejected.
- Price displays from GeckoTerminal/CoinGecko are not policy inputs.
- The council can release only to the exact rows in the batch approved by the
  threshold — a payee or amount not in that batch fails the transaction. The
  policy does not prove real-world delivery; pair it with an acceptance step.
- Network fees are capped by `fee_cap` in the treasury datum. An over-cap fee
  fails the transaction instead of silently draining the treasury.
- `Close` sends the entire remaining balance to the fixed
  `recovery_credential`, requires the council threshold, and works after the
  period ends or once the budget is exhausted. It also works while Settings is
  paused, so a pause can never trap funds.
- `manifest_hash` is computed by the off-chain tool from the canonical
  manifest and rejected if it disagrees with the payout rows. The receipt embeds
  the same manifest, so a verifier can recompute the digest with `shasum -a 256`
  without trusting Tabularius software. The hash still does not prove the
  payees were really paid in the physical world.
- The operator needs no key, but cannot release without the council threshold.

## Reporting

Report a vulnerability privately to the maintainer before opening a public
issue. Do not test against mainnet funds.
