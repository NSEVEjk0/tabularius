# Tabularius

**Treasury, on the record.**

**Live site:** https://tabularius-six.vercel.app  
**Open app:** https://tabularius-six.vercel.app/app

Tabularius is a policy-enforced treasury on Cardano. A team sets its budget,
payee allowlist, per-payee cap, reserve and council threshold once. Every payout
run is then one transaction that either follows those rules exactly or fails —
and it writes an audit receipt anyone can verify.

## The problem

Treasury teams still run payouts on trust and spreadsheets:

- signers approve raw transaction hashes in chat, without seeing the budget or
  the purpose they are funding;
- caps and allowlists sit in a document that the chain does not enforce;
- reserve rules sit in someone's head;
- the audit trail is rebuilt after the money moves.

A normal multisig proves that enough keys signed. It does not prove what they
were allowed to sign.

## The solution

The policy is enforced by the treasury UTxO. One release transaction:

- pays only the exact rows in the approved batch, each to an allowlisted payee;
- moves the withheld reserve;
- writes an audit receipt with the program, purpose, batch reference, canonical
  manifest hash, gross/reserve/net, payee count and signer count;
- returns the treasury with `spent` advanced;
- never pays more than the datum's fee cap in network fees.

If any row breaks the policy — a payee or amount not in the approved batch, over
budget, over the per-payee cap, outside the allowlist, outside the release
window, not enough signatures, wrong reserve, a foreign asset, or a missing
receipt — the whole transaction fails.

When the budget is exhausted or the period ends, a council-signed `Close`
action can send the remaining balance to the treasury's fixed recovery
credential. Close is deliberately allowed while Settings is paused, so funds can
always be recovered.

The same validator covers **grant payroll**, **vendor payouts** and **DAO
payroll**.

## Business model

Treasury operations are recurring work, so Tabularius is sold as a recurring
subscription rather than a one-off deployment. Buyers already spend on this
workflow today: bookkeeping, spreadsheet administration, or council time.

| Plan | Price | Who it is for |
| --- | --- | --- |
| Starter | Free | one treasury, up to 10 payees |
| Team | $199 / treasury / month | teams running a monthly batch |
| Scale | $499 / month + 20 bps | multiple programmes and treasuries |
| Auditor | $49 / seat / month | read-only evidence review |

The free tier is the entry point. The recurring fee follows the payout and audit
cycle: every run adds a receipt in the same format, which raises switching costs
over time. The paid pilot offer is in [`PILOT.md`](PILOT.md); the security
boundary is in [`SECURITY.md`](SECURITY.md).

## The details

- **Policy enforced by the asset.** Budget, allowlist, caps, reserve and
  signatures are checked by the script, not a spreadsheet.
- **The receipt is created with the payout.** No reconstructing the story later.
- **Human-readable approvals.** The council signs a batch and its policy, not an
  opaque hex blob.
- **Built on cardano-init and ContractsLibrary.** Settings is the
  protocol-wide pause gate, and the library's M-of-N predicate approves the
  council threshold.
- **One validator, three templates.** Grants, vendors and DAO payroll do not need
  separate contracts.
- **Any native asset.** ADA, USDM, USDCx or any Cardano token; one denomination
  per treasury, with exact asset accounting and an ADA fee buffer. USD values
  are display-only from GeckoTerminal/CoinGecko.
- **Fits existing custody.** For large public treasuries, it is the payout and
  evidence layer above audited custody, not a replacement for it.

## Built with

`cardano-init`, `ContractsLibrary`, Aiken, MeshJS and Yaci DevKit — all
open-source. The treasury validator, off-chain builders and frontend are this
project's own code.

## Run it

```bash
just build          # Aiken blueprint + MeshJS library
just test           # unit tests + Yaci devnet round-trip
just frontend       # product UI + preprod read-only view (port 4175)
```

Local devnet flow:

```bash
just -f devnet/Justfile dev
just -f off-chain/Justfile settings-init
just -f off-chain/Justfile create ../examples/treasury.config.json
# copy the printed treasury tx into ../examples/batch.json, then approve a digest:
just -f off-chain/Justfile manifest ../examples/batch.json
# write the printed sha256 into ../examples/batch.json as "manifestHash"
just -f off-chain/Justfile disburse ../examples/batch.json
# after the budget is exhausted or the period ends:
just -f off-chain/Justfile close ../examples/close.json
```

`disburse` recomputes the canonical manifest from the payout rows and refuses
the batch if its `manifestHash` disagrees. The receipt embeds the canonical
manifest and the digest stored on-chain, so a third party can verify it with
`shasum -a 256` and no Tabularius tooling.

`examples/treasury.usdm.config.json` is the same policy denominated in a native
asset (the example uses a placeholder policy id). `close.json` is a council-only
recovery transaction; it requires the treasury's recovery address and signature
threshold.

## Configuration

Provider and address settings for the frontend live in
[`frontend/.env.example`](frontend/.env.example); copy it to `frontend/.env` and
set a preprod Blockfrost project id (or a Blockfrost-compatible base URL such as
a Demeter project endpoint). The root [`.env.example`](.env.example) documents
the optional shared connection variables; blank values fall back to public
providers. `.env` files, mnemonics and provider keys are local-only and never
committed.

## Preprod

Live on Cardano preprod.

| Item | Value |
| --- | --- |
| Network | preprod |
| Frontend | https://tabularius-six.vercel.app |
| Settings address | `addr_test1wzkuel38uhl4hp6yy80ac06ct20allud8z74tym0zqplc2cz6lc5d` |
| Settings policy id | `adccfe27e5ff5b874421dfdc3f585a9fdfff8d38bd55936f1003fc2b` |
| Settings token | `73657474696e6773` |
| Settings launch tx | `725667059fc5e2746bd9c12bc85ce89534ef546c4f6c4628de03918432c655d1` |
| Treasury script address | `addr_test1wru29t6p7yjssg29mdxrr8e30hmqjl4a7t2hv8yg6am988gykvj26` |
| Treasury script hash | `f8a2af41f125082145db4c319f317df6097ebdf2d5761c88d776539d` |
| Treasury create tx | `13cb0ffb6103726264fc9374e065d39899ece559e57fe0fe0ecd75ca5ab0bc9f` |
| Example disbursement tx | `259afdbf22908256f27484d8d5de1c83b0eb5caebaa8b1d42f5a49c0d63f3811` |
| Receipt output | `259afdbf22908256f27484d8d5de1c83b0eb5caebaa8b1d42f5a49c0d63f3811#3` |
| Canonical manifest SHA-256 | `c7497c2f1577b75edb88579fc9f7f18c9ada9a9e9347dcb0b11c9e851e1e36f3` |
| Close / recovery tx | `4ee1d171af855d998dda48bf4a6141ef81c6ba35073b32b9981f2113b0ef7ec1` |

The example treasury is `PREPROD-DEMO / M1` with a 10 ADA budget, two
5 ADA payouts, a 1 ADA reserve and a 2.5 ADA receipt. After the batch the
treasury's `spent` equals its budget, so the council can recover the remaining
5.5 ADA. The receipt is at
`addr_test1qrumfupfe3z6cj4grpvpqtxdzg5ywp0n2sd77yza6g5y97q4k8p0jr0eh7puxa3nuwah7dtf0apww2w8y7drz85j7p0sl4q8tc`.

The batch, receipt and canonical manifest for this run are published in
[`examples/preprod/`](examples/preprod).

Receipt verification:

```bash
shasum -a 256 examples/preprod/PREPROD-M1.manifest.json
# c7497c2f1577b75edb88579fc9f7f18c9ada9a9e9347dcb0b11c9e851e1e36f3
```

The same 64-hex digest is stored in the receipt datum at output `#3`, next to
the gross, reserve and net totals. Changing one payout amount changes the
digest and the validator rejects the transaction.

Recovery demo: `PREPROD-CLOSE` is a separate 10 ADA treasury whose period had
already ended when it was created. Its
[close transaction](https://preprod.cardanoscan.io/transaction/4ee1d171af855d998dda48bf4a6141ef81c6ba35073b32b9981f2113b0ef7ec1)
spent the treasury and sent the whole 8 ADA remainder (10 ADA less the 2 ADA
fee, inside the 5 ADA fee cap) to the recovery credential.

![Tabularius home](frontend/screenshots/home-desktop.png)

![Tabularius live on preprod](frontend/preprod-live.png)

## Team

**Team:** crushers

- CRYPTFRANI — chijiokechukwuka387 [at] gmail [dot] com
- GitHub: [@NSEVEjk0](https://github.com/NSEVEjk0)
