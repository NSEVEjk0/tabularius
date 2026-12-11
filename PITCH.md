# Tabularius — pitch

**Treasury, on the record.**

Tabularius is a policy-enforced treasury for Cardano. It turns a payout batch
into one transaction that must satisfy the treasury's budget, allowlist,
per-payee cap, release window, reserve and council threshold — and that writes a
verifiable audit receipt as part of the same transaction.

## The problem

Funded teams, DAOs and operators run payouts every month. The controls around
those payouts are still manual:

- approvals happen on raw transaction hashes in chat;
- budget and payee caps sit in spreadsheets;
- reserve rules and allowlists sit in someone's head;
- the audit trail is reconstructed after the money moves.

A raw multisig proves that N keys signed. It does not prove what they were
allowed to sign. That gap is expensive for teams with reporting obligations and
for the finance people who have to assemble evidence later.

## The product

A treasury UTxO carries the policy. One release transaction:

1. pays exactly the approved batch rows their net amounts;
2. moves the withheld reserve;
3. writes a structured audit receipt with the program, purpose, canonical manifest hash,
   batch reference, gross/reserve/net, entry count and signer count;
4. returns the treasury with `spent` advanced;

It also caps network fees, and a council-signed `Close` action returns the
remaining balance to a fixed recovery credential after expiry or budget
exhaustion — even while Settings is paused. Any deviation fails completely.
The same validator serves three templates: **grant payroll**, **vendor
payouts** and **DAO payroll**.

The protocol is bound to a ContractsLibrary **Settings** instance. Pausing
Settings stops every treasury release without redeploying a script; council
authorization uses the library's M-of-N predicate. That gives the product a
standard custody/guardrail layer instead of another bespoke multisig.

## Who pays

The buyer already pays for this workflow somewhere — a bookkeeper, a spreadsheet
consultant, or hours of council time.

- **Grant-funded teams** — milestone payroll plus a receipt package per release.
- **DAOs** — recurring contributor pay with an allowlist and a hard budget.
- **Operators and vendors** — invoice batches with an exact reserve.
- **Finance leads and auditors** — read-only evidence instead of a export
  scramble.

## Business model

Recurring, because the work recurs.

| Plan | Price | Includes |
| --- | --- | --- |
| Starter | Free | one treasury, up to 10 payees, receipt export |
| Team | $199 / treasury / month | unlimited payees, signer collection, audit archive |
| Scale | $499 / month + 20 bps | multiple treasuries, API, finance/auditor roles |
| Auditor | $49 / seat / month | read-only verification workspace and evidence packs |

A Team treasury is about **$2,388 ACV**; Scale is about **$5,988 ACV plus
usage**. The free tier is a real onboarding path, not a demo: one team can run
one grant cycle, then expand to more treasuries or auditor seats.

## Why now

Cardano's funded teams are being asked for more milestone and financial
evidence, not less. The tooling stack now makes the product practical:

- Aiken for a small, auditable policy validator;
- MeshJS for transaction building;
- ContractsLibrary Settings for a standard pause/config layer;
- CIP-57 blueprints so the off-chain code binds to the compiled validator;
- Yaci DevKit for a real create → disburse → verify loop in CI.

## Competition

- **Sundae Labs treasury-contracts / Intersect tooling** — open infrastructure
  for safe holding, permissions and milestone release. Not a paid workflow
  product, and not a batch-payroll + receipt loop.
- **Toku** — full payroll/EOR and compliance, with real scale. Much broader than
  a treasury policy; Tabularius is the tight on-chain control and evidence layer.
- **Sablier / Superfluid on EVM** — mature streaming/payroll. Account-based
  chains make the atomic "policy + batch + receipt" shape less natural than on
  Cardano's eUTxO model.

Tabularius is not claiming to invent treasury controls. The differentiated piece
is the combination: **policy in the treasury UTxO + one atomic batch + a
structured receipt produced with the payout**, packaged for teams that already
have an audit obligation.

For a large public treasury already using audited custody (for example
Sundae/Intersect contracts), Tabularius is the workflow and evidence layer above
that custody, not a replacement for it. For a team that does not have a custom
integration, it is the whole controlled payout flow.

## Go-to-market

1. Start with grant-funded teams and DAOs already running monthly payouts.
2. Partner with grant programs and audit/review firms that want a standard
   evidence package.
3. Expand from grant payroll to vendor payouts and DAO payroll on the same
   account.
4. Add an auditor workspace and an API for finance teams.

## Moat

- The policy/receipt ABI and the off-chain builders become the integration
  surface; switching costs rise once a treasury's history is recorded in receipts.
- The audit package is the retention hook: every cycle produces another piece of
  evidence in the same format.
- ContractsLibrary composition keeps the custody layer standard, so the product
  can focus on the workflow and evidence.

## Roadmap

- **Now:** policy treasury, three templates, any native-asset denomination,
  Settings pause, receipt export, devnet-tested round-trip, and a live preprod
  deployment with a verified example receipt.
- **Next:** auditor verification workspace, receipt indexer, and
  scheduled/recurring templates.
- **Later:** Smart Wallet custody composition, policy-as-a-primitive for other
  protocols, selective-disclosure evidence.

## Risks and honest limits

- One treasury has one denomination. ADA, USDM/USDCx or any native asset is
  supported; mixed-asset baskets are not. USD prices are display-only from
  GeckoTerminal/CoinGecko (`spec/multi-asset.md`).
- The script enforces the policy, not real-world delivery; pair it with an
  acceptance step where that matters.
- ContractsLibrary is a pre-release preview and is not audited. The trust
  boundary is documented in [`SECURITY.md`](SECURITY.md): Settings can pause,
  not move funds.
- No customer LOIs yet. The paid pilot offer and LOI template are in
  [`PILOT.md`](PILOT.md).
- The market of funded teams/DAOs is real but not mass-market; vendor payouts
  are the larger expansion path.
