# Protocol specification

This folder holds the **specification** of tabularius: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `giftcard.md`). Add new ones next
  to it and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`treasury.md`](treasury.md): **Tabularius**, the policy-enforced treasury
  with audit receipts, bound to a contracts-library Settings pause flag.
- [`multi-asset.md`](multi-asset.md): asset denominations — ADA or any Cardano
  native asset, one per treasury. GeckoTerminal pricing is display-only.
- [`giftcard.md`](giftcard.md): the cardano-init worked example, kept as a
  reference fixture and a test of the Settings integration.
