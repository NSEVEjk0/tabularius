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
  receive a release, and each has a per-batch gross cap. The exact entries in
  the approved batch are the only outputs a release may create; the allowlist
  alone is not sufficient.
- **Reserve holder** — a credential that receives the withheld reserve.
- **Receipt holder** — a credential that receives the audit receipt UTxO.
- **Settings instance** — a contracts-library Settings UTxO, read as a
  reference input. It carries the protocol-wide pause flag. While paused, no
  treasury can release funds.
- **Operator** — anyone who assembles and submits a release. The operator does
  not need to be on the council, but cannot release funds without signatures.

## Assets

- **Denomination** — each treasury pays in one asset: ADA or any Cardano native
  asset (policy id + asset name). The datum tracks the policy budget and total
  gross spent in that asset's smallest unit.
- **ADA buffer** — a native-asset treasury also holds ADA for the transaction
  fee and the minimum ADA on payee/reserve outputs. ADA is accounted for
  separately from the denomination.

## Validator

`treasury.treasury.spend` is parameterised by the Settings policy id and token
name. Its datum is inline; its redeemer is a `TreasuryAction`:

```aiken
TreasuryAction {
  Disburse(DisbursementRedeemer)
  Close
}
```

Every release carries the Settings UTxO as a reference input, and the validator
reads `pause_protocol` from it. `Close` does not require Settings (see
*Close / recovery*).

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
| 15 | `denomination` | ADA \| Asset{policy_id, asset_name} | the asset this treasury pays in |
| 16 | `fee_cap` | int | maximum network fee a release or close may pay, lovelace |
| 17 | `recovery_credential` | credential | fixed destination of a `Close` |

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
| 12 | `denomination` | ADA \| Asset{policy_id, asset_name} |

## Transactions

### Open

Spends a wallet UTxO and creates one treasury UTxO at the script address with an
inline `TreasuryDatum` and the initial funds. `spent = 0`. The budget is a policy
cap; the UTxO may hold more lovelace, which pays future fees and the receipt.

### Release (disburse)

Spends exactly one treasury UTxO and produces:

1. one output per entry, at the payee's address, for
   `amount - reserve_for(amount)` in the treasury denomination;
   for a native asset it also carries the minimum ADA;
2. one reserve output for the exact sum of withheld reserve, unless it is zero;
3. exactly one receipt output with `receipt_lovelace` and the expected
   `ReceiptDatum`;
4. exactly one treasury change output with the same policy datum and
   `spent := spent + gross`.

The transaction must be signed by at least `threshold` council keys, have its
whole validity range inside `[period_start, period_end]` (both POSIX
milliseconds, the unit Plutus sees), keep `fee <= fee_cap`, and conserve
lovelace: `sum(inputs) = sum(outputs) + fee`.

Outputs are restricted to the exact approved batch. A payee not named in the
redeemer's entries cannot receive an output, even if it is on the datum's
allowlist.

### Close / recovery

`TreasuryAction::Close` spends the treasury and produces exactly one output, to
the datum's `recovery_credential`, carrying every asset in the treasury (minus
the network fee). It requires the council threshold and `fee <= fee_cap`.

Close is allowed when the release period has ended **or** when
`spent >= budget`. It deliberately does not read the Settings pause flag: a
protocol-wide pause may stop new releases, but it must never be able to trap
funds. A council can always recover them.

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
  `amount - reserve_for(amount)` in the denomination.
- **Exact reserve.** The reserve credential receives exactly the withheld sum
  in the denomination.
- **Exact receipt value.** The receipt credential receives exactly
  `receipt_lovelace`.
- **Approved batch only.** A payee output is allowed only for an entry in the
  redeemer (exact payee, exact net amount), and only once. The datum allowlist
  is a second gate, not a blanket payout permission.
- **Allowed outputs.** Every output goes to the treasury, an entry in the
  approved batch, the reserve credential or the receipt credential.
- **Denomination only.** A payee, reserve or treasury output may not carry an
  asset outside the treasury denomination (beyond the ADA minimum for
  native-asset payouts).
- **Fee cap.** `fee <= fee_cap`.
- **Exact change datum.** The treasury change datum equals the input datum with
  `spent` advanced by gross.
- **One treasury output.** Exactly one output returns to the treasury address.
- **Exact receipt datum.** The receipt output's inline datum equals the fields
  derived from the datum and redeemer.
- **Denomination conservation.** `sum(input denomination) =
  sum(output denomination)`, except ADA where the fee is subtracted.
- **Fee conservation.** `sum(input lovelace) = sum(output lovelace) + fee`.
- **Receipt clean.** A native-asset receipt output carries none of the
  treasury denomination.
- **Settings reference.** The Settings UTxO is present as a reference input,
  holds the settings NFT, and its `current` value decodes to
  `ProtocolSettings`.

## Trust and limits

- The council can release only the exact batch it approved, to allowlisted
  payees, up to the caps. The script enforces the policy; it does not judge
  whether a milestone was delivered. Pair it with a real-world acceptance step
  if that matters.
- `manifest_hash` is the SHA-256 of a canonical manifest (fixed key order,
  compact JSON, decimal-string amounts). The CLI recomputes it from the payout
  rows and refuses a batch whose stated hash differs. The receipt embeds the
  manifest, so a verifier can recompute the digest with `shasum -a 256`; the
  hash binds the approved rows but does not prove delivery.
- `Close` can recover the whole remaining balance to the fixed recovery
  credential after expiry or budget exhaustion, including while Settings is
  paused.
- One treasury has one denomination. A team that pays both ADA and USDM runs
  two treasuries; the policy does not mix assets in one batch.
- Prices shown in the UI come from GeckoTerminal/CoinGecko and are display-only;
  the policy always enforces amounts in the denomination's own units.
- A treasury UTxO below the minimum ADA requirement cannot be returned; the
  release builder refuses to leave less than a configurable floor.
