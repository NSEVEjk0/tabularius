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

- pays every payee their net amount;
- moves the withheld reserve;
- writes an audit receipt with the program, purpose, batch reference, manifest
  hash, gross/reserve/net, payee count and signer count;
- returns the treasury with `spent` advanced.

If any row breaks the policy — over budget, over the per-payee cap, outside the
allowlist, outside the release window, not enough signatures, wrong reserve or a
missing receipt — the whole transaction fails.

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
just -f off-chain/Justfile create examples/treasury.config.json
just -f off-chain/Justfile disburse examples/batch.json
```

`examples/treasury.usdm.config.json` is the same policy denominated in a native
asset (the example uses a placeholder policy id).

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
| Treasury script address | `addr_test1wpk4pt3s9uzh33qwmsvtuccghxu6jp805tmfhenluv2nyvqr9n9cm` |
| Treasury script hash | `6d50ae302f0578c40edc18be6308b9b9a904efa2f69be67fe3153230` |
| Treasury create tx | `b869b3f0aea6ce03e0caef10069b0bc6f252dc79e1c5a698debe979e2c7347b7` |
| Example disbursement tx | `cdef8f1df05251cbf6b8d9a561478ca0e4cc324d47c7747d16c9d2152f33ab3e` |
| Receipt output | `cdef8f1df05251cbf6b8d9a561478ca0e4cc324d47c7747d16c9d2152f33ab3e#3` |

The example treasury is `PREPROD-DEMO / M1` with a 10 ADA budget, two
payees, a 1 ADA reserve and a 2.5 ADA receipt. The receipt is at
`addr_test1qrumfupfe3z6cj4grpvpqtxdzg5ywp0n2sd77yza6g5y97q4k8p0jr0eh7puxa3nuwah7dtf0apww2w8y7drz85j7p0sl4q8tc`.

![Tabularius home](frontend/screenshots/home-desktop.png)

![Tabularius live on preprod](frontend/preprod-live.png)

## Team

**Team:** crushers

- CRYPTFRANI — chijiokechukwuka387 [at] gmail [dot] com
- GitHub: [@NSEVEjk0](https://github.com/NSEVEjk0)
