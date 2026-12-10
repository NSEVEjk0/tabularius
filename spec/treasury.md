# Tabularius — policy-enforced treasury

Tabularius is a treasury account whose spending rules are enforced by a Cardano script,
not in a spreadsheet. Each release is one transaction that pays every payee,
withholds a reserve, and writes an inline **audit receipt** describing exactly
what moved and who approved it.

The same policy serves three common treasury jobs. The template is a label on
the account; the script and its ABI are identical for all three.

| Template | `program_id` | `purpose_id` | Typical batch |
| --- | --- | --- | --- |
| `grant-payroll` | grant reference | milestone | contributor payroll for a funded milestone |
| `vendor-payouts` | programme / budget | invoice batch or quarter | approved vendor invoices |
| `dao-payroll` | DAO treasury | pay cycle | recurring contributor pay |

## Actors

- **Council** — a set of verification keys and a threshold. A release needs at
  least `threshold` council signatures.
- **Payees** — an allowlist of verification key hashes. Only these keys can
  receive a release, and each has a per-batch gross cap.
- **Reserve holder** — a credential that receives the withheld reserve.
- **Receipt holder** — a credential that receives the audit receipt UTxO.
- **Settings instance** — a contracts-library Settings UTxO, read as a
  reference input. It carries the protocol-wide pause flag. While paused, no
  treasury can release funds.
- **Operator** — anyone who assembles and submits a release. The operator does
  not need to be on the council, but cannot release funds without signatures.

## Assets

- **Lovelace** — the treasury holds ADA. The datum tracks the policy budget and
  the total gross spent; the UTxO holds the actual funds.
- **No native assets** are handled by this validator in v1. The script conserves
  lovelace exactly; other assets on the treasury UTxO would be locked, so a
  production deployment should keep the treasury lovelace-only or extend the
  conservation check to every asset.

## Validator

`treasury.treasury.spend` is parameterised by the Settings policy id and token
name. Its datum is inline; its redeemer is a `DisbursementRedeemer`. Every
release carries the Settings UTxO as a reference input, and the validator reads
`pause_protocol` from it.

### `TreasuryDatum`

Fields are listed in declaration order. This order is the off-chain ABI.

| # | Field | Type | Meaning |
| --- | --- | --- | --- |
| 0 | `program_id` | bytes | grant, programme or DAO identifier |
| 1 | `purpose_id` | bytes | milestone, batch, quarter or pay cycle |
| 2 | `template` | bytes | `grant-payroll`, `vendor-payouts` or `dao-payroll` |
| 3 | `council` | list&lt;bytes&gt; | council verification key hashes |
| 4 | `threshold` | int | signatures required |
| 5 | `budget` | int | lifetime gross cap, lovelace |
| 6 | `spent` | int | lifetime gross already released, lovelace |
| 7 | `period_start` | int | first instant a release can be valid in, POSIX milliseconds |
| 8 | `period_end` | int | last instant a release can be valid in, POSIX milliseconds |
| 9 | `per_payee_cap` | int | maximum gross for one payee in one batch |
| 10 | `payees` | list&lt;bytes&gt; | allowlisted payment key hashes |
| 11 | `reserve_bps` | int | reserve withheld from each gross, basis points (0–10000) |
| 12 | `reserve_credential` | credential | where the reserve goes |
| 13 | `receipt_credential` | credential | where the audit receipt goes |
| 14 | `receipt_lovelace` | int | exact lovelace in the receipt output |

### `DisbursementRedeemer`

| # | Field | Type | Meaning |
| --- | --- | --- | --- |
| 0 | `entries` | list&lt;Entry&gt; | one entry per payee |
| 1 | `manifest_hash` | bytes | digest of the off-chain batch manifest |
| 2 | `purpose_id` | bytes | must equal the datum's `purpose_id` |
| 3 | `batch_reference` | bytes | human reference for this release |

`Entry` is `{ payee: VerificationKeyHash, amount: int, reference: bytes }`.
`amount` is **gross** lovelace; `reference` is an invoice, ticket or line ID.

### `ReceiptDatum`

| # | Field | Type |
| --- | --- | --- |
| 0 | `program_id` | bytes |
| 1 | `purpose_id` | bytes |
| 2 | `template` | bytes |
| 3 | `manifest_hash` | bytes |
| 4 | `batch_reference` | bytes |
| 5 | `gross` | int |
| 6 | `reserve` | int |
| 7 | `net` | int |
| 8 | `entry_count` | int |
| 9 | `signer_count` | int |
| 10 | `period_start` | int (POSIX ms) |
| 11 | `period_end` | int (POSIX ms) |

## Transactions

### Open

Spends a wallet UTxO and creates one treasury UTxO at the script address with an
inline `TreasuryDatum` and the initial funds. `spent = 0`. The budget is a policy
cap; the UTxO may hold more lovelace, which pays future fees and the receipt.

### Release (disburse)

Spends exactly one treasury UTxO and produces:

1. one output per entry, at the payee's address, for
   `amount - reserve_for(amount)`;
2. one reserve output for the exact sum of withheld reserve, unless it is zero;
3. exactly one receipt output with `receipt_lovelace` and the expected
   `ReceiptDatum`;
4. exactly one treasury change output with the same policy datum and
   `spent := spent + gross`.

The transaction must be signed by at least `threshold` council keys, have its
whole validity range inside `[period_start, period_end]` (both POSIX
milliseconds, the unit Plutus sees), and conserve lovelace:
`sum(inputs) = sum(outputs) + fee`.

## Invariants

The validator rejects a release unless all of these hold:

- **Protocol not paused.** `pause_protocol` in the Settings UTxO is `False`.
- **Authorization.** The contracts-library `members_signed` predicate accepts
  at least `threshold` distinct council keys in `tx.extra_signatories`.
- **Window.** The whole validity range is inside the release period.
- **Budget.** `spent + gross <= budget`.
- **Reserve bounds.** `0 <= reserve_bps <= 10000`.
- **Distinct recipients.** The reserve and receipt credentials differ, and the
  receipt output holds a positive amount of lovelace.
- **Non-empty, distinct entries.** A batch has at least one entry and no payee
  appears twice.
- **Payee policy.** Every entry has a positive amount, is at or below
  `per_payee_cap`, and is on the allowlist.
- **Purpose.** The redeemer's `purpose_id` equals the datum's.
- **Exact net pay.** Each payee's total outputs equal
  `amount - reserve_for(amount)`.
- **Exact reserve.** The reserve credential receives exactly the withheld sum.
- **Exact receipt value.** The receipt credential receives exactly
  `receipt_lovelace`.
- **Allowed outputs.** Every output goes to the treasury, a payee, the reserve
  credential or the receipt credential.
- **Exact change datum.** The treasury change datum equals the input datum with
  `spent` advanced by gross.
- **One treasury output.** Exactly one output returns to the treasury address.
- **Exact receipt datum.** The receipt output's inline datum equals the fields
  derived from the datum and redeemer.
- **Conservation.** `sum(input lovelace) = sum(output lovelace) + fee`.
- **Settings reference.** The Settings UTxO is present as a reference input,
  holds the settings NFT, and its `current` value decodes to
  `ProtocolSettings`.

## Trust and limits

- The council can release funds to any allowlisted payee, up to the caps. The
  script enforces the policy; it does not judge whether a milestone was
  delivered. Pair it with a real-world acceptance step if that matters.
- `manifest_hash` anchors an off-chain manifest but does not prove its content.
  A verifier should recompute it from the published CSV/JSON.
- v1 conserves lovelace only. Tokens sent to the treasury are not released by
  this validator; keep the account lovelace-only.
- A treasury UTxO below the minimum ADA requirement cannot be returned; the
  release builder refuses to leave less than a configurable floor.
