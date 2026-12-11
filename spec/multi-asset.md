# Asset denominations

A treasury is denominated in **one asset** at a time: ADA or any Cardano native
asset. That keeps exact accounting and avoids a mixed-asset basket whose price
would have to be trusted on-chain.

```
Denomination = ADA | Asset { policy_id: PolicyId, asset_name: AssetName }
```

The datum carries the denomination; `budget`, `spent`, `per_payee_cap` and
entry amounts are in that asset's smallest unit. A treasury never mixes
denominations. A team that pays ADA and USDM runs two treasuries.

## Accounting

- Payee outputs must carry exactly `net` of the treasury asset.
- The reserve output must carry exactly the withheld asset amount.
- The treasury continuation must carry the remaining asset amount.
- The receipt records the denomination and gross/reserve/net in asset units.
- ADA is a separate fee/min-UTxO buffer: every payee output and the reserve
  output need a minimum ADA amount, paid from the treasury's ADA balance.
- Conservation is checked twice: exact asset quantity and lovelace
  (`inputs = outputs + fee`).
- Caps are in asset units, not USD. A UI may show an indicative USD value from
  an oracle, but the policy enforces the asset amount.

## Price display

The UI may show an indicative USD value from GeckoTerminal Cardano pools (with
CoinGecko for ADA). The price is display-only; the validator never reads it.
If a pool is missing or rate-limited, the UI shows the raw asset amount instead
of inventing a valuation.

## Migration

Deploy a new treasury for the asset (the script address is parameterised by
Settings, and the denomination is in the datum). Existing ADA treasuries keep
working; a team can run an ADA treasury and a USDM treasury side by side.
