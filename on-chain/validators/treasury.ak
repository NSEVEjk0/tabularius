use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets
use cardano/address
use cardano/assets.{AssetName, Assets, PolicyId}
use contracts_library/smart_wallet/checks
use protocol_settings.{ProtocolSettings}
use helpers.{mock_settings_input, test_settings_policy, test_settings_token_name}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input, placeholder,
}

// Tabularius — a policy-enforced treasury with audit receipts.
//
// One validator covers three disbursement templates with the same ABI:
//   • grant-payroll   — milestone-gated grant money to named contributors
//   • vendor-payouts  — invoice batches to approved vendors
//   • dao-payroll     — recurring contributor pay from a DAO treasury
//
// `template`, `program_id` and `purpose_id` are opaque labels: the policy is
// identical for every template, so a treasury can be created for any of them
// without a new validator or a new parameterisation.
//
// A treasury has one denomination: ADA or any native asset. Policy amounts and
// the receipt totals are in that asset's smallest unit; native-asset treasuries
// also carry ADA for the fee and minimum-UTxO outputs.
//
// The validator is parameterised by a contracts-library Settings instance
// (policy id + token name). Each release reads `pause_protocol` from that
// Settings UTxO as a reference input; pausing Settings stops every treasury
// bound to it without redeploying the script.

pub type Entry {
  payee: VerificationKeyHash,
  amount: Int,
  reference: ByteArray,
}

pub type DisbursementRedeemer {
  entries: List<Entry>,
  manifest_hash: ByteArray,
  purpose_id: ByteArray,
  batch_reference: ByteArray,
}

pub type Denomination {
  Ada
  Asset { policy_id: PolicyId, asset_name: AssetName }
}

pub type TreasuryAction {
  Disburse(DisbursementRedeemer)
  Close
}

pub type TreasuryDatum {
  program_id: ByteArray,
  purpose_id: ByteArray,
  template: ByteArray,
  council: List<VerificationKeyHash>,
  threshold: Int,
  budget: Int,
  spent: Int,
  period_start: Int,
  period_end: Int,
  per_payee_cap: Int,
  payees: List<VerificationKeyHash>,
  reserve_bps: Int,
  reserve_credential: Credential,
  receipt_credential: Credential,
  receipt_lovelace: Int,
  denomination: Denomination,
  fee_cap: Int,
  recovery_credential: Credential,
}

pub type ReceiptDatum {
  program_id: ByteArray,
  purpose_id: ByteArray,
  template: ByteArray,
  manifest_hash: ByteArray,
  batch_reference: ByteArray,
  gross: Int,
  reserve: Int,
  net: Int,
  entry_count: Int,
  signer_count: Int,
  period_start: Int,
  period_end: Int,
  denomination: Denomination,
}

fn sum_amounts(entries: List<Entry>) -> Int {
  list.foldl(entries, 0, fn(entry, acc) { acc + entry.amount })
}

fn reserve_for(amount: Int, bps: Int) -> Int {
  (amount * bps) / 10000
}

fn net_for(amount: Int, bps: Int) -> Int {
  amount - reserve_for(amount, bps)
}

fn reserve_total(entries: List<Entry>, bps: Int) -> Int {
  list.foldl(entries, 0, fn(entry, acc) { acc + reserve_for(entry.amount, bps) })
}

fn signer_count(council: List<VerificationKeyHash>, signers: List<VerificationKeyHash>) -> Int {
  list.length(
    list.filter(council, fn(member) {
      list.any(signers, fn(signer) { signer == member })
    }),
  )
}

fn output_credential(output: Output) -> Credential {
  output.address.payment_credential
}

fn amount_of(value: Assets, denomination: Denomination) -> Int {
  when denomination is {
    Ada -> assets.lovelace_of(value)
    Asset { policy_id, asset_name } ->
      assets.quantity_of(value, policy_id, asset_name)
  }
}

fn paid_to(
  tx: Transaction,
  payee: VerificationKeyHash,
  denomination: Denomination,
) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) {
    when output_credential(output) is {
      VerificationKey(hash) ->
        if hash == payee {
          acc + amount_of(output.value, denomination)
        } else {
          acc
        }
      Script(_) -> acc
    }
  })
}

fn paid_to_asset_credential(
  tx: Transaction,
  credential: Credential,
  denomination: Denomination,
) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) {
    if output_credential(output) == credential {
      acc + amount_of(output.value, denomination)
    } else {
      acc
    }
  })
}

fn paid_to_lovelace_credential(tx: Transaction, credential: Credential) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) {
    if output_credential(output) == credential {
      acc + assets.lovelace_of(output.value)
    } else {
      acc
    }
  })
}

fn receipt_has_no_asset(
  tx: Transaction,
  credential: Credential,
  denomination: Denomination,
) -> Bool {
  when denomination is {
    Ada -> True
    Asset { .. } -> paid_to_asset_credential(tx, credential, denomination) == 0
  }
}

fn count_outputs_to(tx: Transaction, address: Address) -> Int {
  list.length(list.filter(tx.outputs, fn(output) { output.address == address }))
}

fn distinct_payees(entries: List<Entry>) -> Bool {
  list.all(entries, fn(entry) {
    list.length(list.filter(entries, fn(other) { other.payee == entry.payee })) == 1
  })
}

fn treasury_change_matches(
  tx: Transaction,
  own_address: Address,
  expected: TreasuryDatum,
) -> Bool {
  list.any(tx.outputs, fn(output) {
    if output.address != own_address {
      False
    } else {
      when output.datum is {
        InlineDatum(raw) -> {
          expect actual: TreasuryDatum = raw
          actual == expected
        }
        _ -> False
      }
    }
  })
}

fn receipt_matches(
  tx: Transaction,
  credential: Credential,
  expected: ReceiptDatum,
) -> Bool {
  let receipt_outputs =
    list.filter(tx.outputs, fn(output) { output_credential(output) == credential })
  list.length(receipt_outputs) == 1
    && list.all(receipt_outputs, fn(output) {
      when output.datum is {
        InlineDatum(raw) -> {
          expect actual: ReceiptDatum = raw
          actual == expected
        }
        _ -> False
      }
    })
}

fn only_denomination(value: Assets, denomination: Denomination) -> Bool {
  let non_ada = assets.without_lovelace(value)
  when denomination is {
    Ada -> list.is_empty(assets.flatten(non_ada))
    Asset { policy_id, asset_name } ->
      list.all(assets.flatten(non_ada), fn(entry) {
        entry.1st == policy_id && entry.2nd == asset_name
      })
  }
}

fn output_allowed(
  output: Output,
  datum: TreasuryDatum,
  own_address: Address,
  entries: List<Entry>,
) -> Bool {
  let credential = output_credential(output)
  output.address == own_address
    || credential == datum.reserve_credential
    || credential == datum.receipt_credential
    || list.any(entries, fn(entry) { VerificationKey(entry.payee) == credential })
}

fn sum_lovelace_outputs(tx: Transaction) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) { acc + assets.lovelace_of(output.value) })
}

fn sum_lovelace_inputs(tx: Transaction) -> Int {
  list.foldl(tx.inputs, 0, fn(input, acc) { acc + assets.lovelace_of(input.output.value) })
}

fn sum_amount_outputs(tx: Transaction, denomination: Denomination) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) {
    acc + amount_of(output.value, denomination)
  })
}

fn sum_amount_inputs(tx: Transaction, denomination: Denomination) -> Int {
  list.foldl(tx.inputs, 0, fn(input, acc) {
    acc + amount_of(input.output.value, denomination)
  })
}

fn amount_conserved(tx: Transaction, denomination: Denomination) -> Bool {
  when denomination is {
    // ADA pays the fee, so its conservation includes it.
    Ada ->
      sum_amount_inputs(tx, denomination) == sum_amount_outputs(tx, denomination) + tx.fee
    // A native asset never pays the fee; ADA is accounted for separately.
    Asset { .. } ->
      sum_amount_inputs(tx, denomination) == sum_amount_outputs(tx, denomination)
  }
}

pub fn validate(
  datum: TreasuryDatum,
  disbursement: DisbursementRedeemer,
  settings: ProtocolSettings,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  let signers = tx.extra_signatories
  let signed = signer_count(datum.council, signers)
  let gross = sum_amounts(disbursement.entries)
  let reserve = reserve_total(disbursement.entries, datum.reserve_bps)
  let net = gross - reserve
  let own_address = own_input_address(tx, own_ref)
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  let input_value = own_input.output.value

  // The policy: the protocol is not paused, enough council signatures,
  // inside the disbursement window, within budget, under the per-payee cap,
  // and only for distinct allowlisted payees with positive amounts.
  !settings.pause_protocol
    && checks.members_signed(datum.council, datum.threshold, tx.extra_signatories)
    && interval.is_entirely_after(tx.validity_range, datum.period_start - 1)
    && interval.is_entirely_before(tx.validity_range, datum.period_end + 1)
    && datum.spent + gross <= datum.budget
    && datum.reserve_bps >= 0
    && datum.reserve_bps <= 10000
    && datum.reserve_credential != datum.receipt_credential
    && datum.receipt_lovelace > 0
    && datum.fee_cap >= 0
    && tx.fee <= datum.fee_cap
    && only_denomination(input_value, datum.denomination)
    && list.all(tx.outputs, fn(output) {
      only_denomination(output.value, datum.denomination)
    })
    && list.length(disbursement.entries) > 0
    && distinct_payees(disbursement.entries)
    && list.all(disbursement.entries, fn(entry) {
      entry.amount > 0
        && entry.amount <= datum.per_payee_cap
        && list.any(datum.payees, fn(allowed) { allowed == entry.payee })
    })
    && disbursement.purpose_id == datum.purpose_id
    && list.all(disbursement.entries, fn(entry) {
      paid_to(tx, entry.payee, datum.denomination) == net_for(entry.amount, datum.reserve_bps)
    })
    && paid_to_asset_credential(tx, datum.reserve_credential, datum.denomination) == reserve
    && paid_to_lovelace_credential(tx, datum.receipt_credential) == datum.receipt_lovelace
    && receipt_has_no_asset(tx, datum.receipt_credential, datum.denomination)
    && list.all(tx.outputs, fn(output) {
      output_allowed(output, datum, own_address, disbursement.entries)
    })
    && treasury_change_matches(
      tx,
      own_address,
      TreasuryDatum { ..datum, spent: datum.spent + gross },
    )
    && count_outputs_to(tx, own_address) == 1
    && receipt_matches(
      tx,
      datum.receipt_credential,
      ReceiptDatum {
        program_id: datum.program_id,
        purpose_id: datum.purpose_id,
        template: datum.template,
        manifest_hash: disbursement.manifest_hash,
        batch_reference: disbursement.batch_reference,
        gross,
        reserve,
        net,
        entry_count: list.length(disbursement.entries),
        signer_count: signed,
        period_start: datum.period_start,
        period_end: datum.period_end,
        denomination: datum.denomination,
      },
    )
    && sum_lovelace_inputs(tx) == sum_lovelace_outputs(tx) + tx.fee
    && amount_conserved(tx, datum.denomination)

}

/// Council-only recovery. Allowed after the release period or once the budget
/// is exhausted. It deliberately works while Settings is paused: a pause must
/// not be able to lock funds forever. The whole remaining value goes to the
/// recovery credential set when the treasury opened.
pub fn validate_close(
  datum: TreasuryDatum,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect [output] = tx.outputs
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  let input_value = own_input.output.value
  and {
    checks.members_signed(datum.council, datum.threshold, tx.extra_signatories),
    output_credential(output) == datum.recovery_credential,
    tx.fee <= datum.fee_cap,
    interval.is_entirely_after(tx.validity_range, datum.period_end - 1)
      || datum.spent >= datum.budget,
    assets.lovelace_of(output.value) == assets.lovelace_of(input_value) - tx.fee,
    amount_conserved(tx, datum.denomination),
    sum_lovelace_inputs(tx) == sum_lovelace_outputs(tx) + tx.fee,
  }
}

validator treasury(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(datum_opt: Option<Data>, redeemer: Data, own_ref: OutputReference, tx: Transaction) {
    expect Some(raw_datum) = datum_opt
    expect datum: TreasuryDatum = raw_datum
    expect action: TreasuryAction = redeemer
    when action is {
      Disburse(disbursement) -> {
        let settings = protocol_settings.read(tx, settings_policy, settings_token_name)
        validate(datum, disbursement, settings, own_ref, tx)
      }
      Close -> validate_close(datum, own_ref, tx)
    }
  }

  else(_) {
    fail
  }
}

fn own_input_address(tx: Transaction, own_ref: OutputReference) -> Address {
  expect Some(input) = find_input(tx.inputs, own_ref)
  input.output.address
}


// ---------------------------------------------------------------- tests

const script_hash = #"11111111111111111111111111111111111111111111111111111111"
const vk_a = #"21212121212121212121212121212121212121212121212121212121"
const vk_b = #"22222222222222222222222222222222222222222222222222222222"
const vk_c = #"23232323232323232323232323232323232323232323232323232323"
const vk_d = #"24242424242424242424242424242424242424242424242424242424"
const vk_reserve = #"31313131313131313131313131313131313131313131313131313131"
const vk_receipt = #"41414141414141414141414141414141414141414141414141414141"
const council_a = #"51515151515151515151515151515151515151515151515151515151"
const council_b = #"52525252525252525252525252525252525252525252525252525252"
const council_c = #"53535353535353535353535353535353535353535353535353535353"

fn own_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn script_address() -> Address {
  Address { payment_credential: Script(script_hash), stake_credential: None }
}

fn datum() -> TreasuryDatum {
  TreasuryDatum {
    program_id: "GR-2026-012",
    purpose_id: "M2",
    template: "grant-payroll",
    council: [council_a, council_b, council_c],
    threshold: 2,
    budget: 100_000_000,
    spent: 0,
    period_start: 1_000,
    period_end: 2_000,
    per_payee_cap: 30_000_000,
    payees: [vk_a, vk_b, vk_d],
    reserve_bps: 1_000,
    reserve_credential: VerificationKey(vk_reserve),
    receipt_credential: VerificationKey(vk_receipt),
    receipt_lovelace: 2_000_000,
    denomination: Ada,
    fee_cap: 5_000_000,
    recovery_credential: VerificationKey(vk_c),
  }
}

fn disbursement() -> DisbursementRedeemer {
  DisbursementRedeemer {
    entries: [
      Entry { payee: vk_a, amount: 20_000_000, reference: "INV-1" },
      Entry { payee: vk_b, amount: 10_000_000, reference: "INV-2" },
    ],
    manifest_hash: "manifest-hash",
    purpose_id: "M2",
    batch_reference: "BATCH-2026-12",
  }
}

fn receipt_datum() -> ReceiptDatum {
  ReceiptDatum {
    program_id: "GR-2026-012",
    purpose_id: "M2",
    template: "grant-payroll",
    manifest_hash: "manifest-hash",
    batch_reference: "BATCH-2026-12",
    gross: 30_000_000,
    reserve: 3_000_000,
    net: 27_000_000,
    entry_count: 2,
    signer_count: 2,
    period_start: 1_000,
    period_end: 2_000,
    denomination: Ada,
  }
}

fn out(address: Address, lovelace: Int, datum: Datum) -> Output {
  Output { address, value: assets.from_lovelace(lovelace), datum, reference_script: None }
}

fn settings(pause_protocol: Bool) -> ProtocolSettings {
  ProtocolSettings { pause_protocol }
}

fn valid_tx() -> Transaction {
  let change = TreasuryDatum { ..datum(), spent: 30_000_000 }
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own_ref(),
        output: out(script_address(), 100_000_000, InlineDatum(as_data(datum()))),
      },
    ],
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(receipt_datum()))),
      out(script_address(), 67_900_000, InlineDatum(as_data(change))),
    ],
    fee: 100_000,
    validity_range: interval.between(1_100, 1_900),
    extra_signatories: [council_a, council_b],
    reference_inputs: [mock_settings_input(False)],
  }
}

const asset_policy = #"61616161616161616161616161616161616161616161616161616161"
const asset_name = "USDM"

fn native_denomination() -> Denomination {
  Asset { policy_id: asset_policy, asset_name }
}

fn native_datum() -> TreasuryDatum {
  TreasuryDatum {
    ..datum(),
    budget: 10_000,
    per_payee_cap: 5_000,
    denomination: native_denomination(),
  }
}

fn native_disbursement() -> DisbursementRedeemer {
  DisbursementRedeemer {
    entries: [
      Entry { payee: vk_a, amount: 4_000, reference: "INV-1" },
      Entry { payee: vk_b, amount: 2_000, reference: "INV-2" },
    ],
    manifest_hash: "manifest-hash",
    purpose_id: "M2",
    batch_reference: "BATCH-2026-12",
  }
}

fn native_receipt() -> ReceiptDatum {
  ReceiptDatum {
    ..receipt_datum(),
    gross: 6_000,
    reserve: 600,
    net: 5_400,
    denomination: native_denomination(),
  }
}

fn native_value(lovelace: Int, quantity: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(asset_policy, asset_name, quantity)
}

fn native_out(address: Address, lovelace: Int, quantity: Int, datum: Datum) -> Output {
  Output {
    address,
    value: native_value(lovelace, quantity),
    datum,
    reference_script: None,
  }
}

fn native_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own_ref(),
        output: native_out(
          script_address(),
          100_000_000,
          10_000,
          InlineDatum(as_data(native_datum())),
        ),
      },
    ],
    outputs: [
      native_out(address.from_verification_key(vk_a), 2_000_000, 3_600, NoDatum),
      native_out(address.from_verification_key(vk_b), 2_000_000, 1_800, NoDatum),
      native_out(address.from_verification_key(vk_reserve), 2_000_000, 600, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(native_receipt()))),
      native_out(
        script_address(),
        91_900_000,
        4_000,
        InlineDatum(as_data(TreasuryDatum { ..native_datum(), spent: 6_000 })),
      ),
    ],
    fee: 100_000,
    validity_range: interval.between(1_100, 1_900),
    extra_signatories: [council_a, council_b],
    reference_inputs: [mock_settings_input(False)],
  }
}

test valid_native_asset_disbursement() {
  validate(
    native_datum(),
    native_disbursement(),
    settings(False),
    own_ref(),
    native_tx(),
  )
}

test rejects_native_asset_wrong_amount() fail {
  let tx = Transaction {
    ..native_tx(),
    outputs: [
      native_out(address.from_verification_key(vk_a), 2_000_000, 3_500, NoDatum),
      native_out(address.from_verification_key(vk_b), 2_000_000, 1_800, NoDatum),
      native_out(address.from_verification_key(vk_reserve), 2_000_000, 600, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(native_receipt()))),
      native_out(
        script_address(),
        91_900_000,
        4_100,
        InlineDatum(as_data(TreasuryDatum { ..native_datum(), spent: 6_000 })),
      ),
    ],
  }
  validate(native_datum(), native_disbursement(), settings(False), own_ref(), tx)
}

test rejects_native_asset_leaking_to_receipt() fail {
  let tx = Transaction {
    ..native_tx(),
    outputs: [
      native_out(address.from_verification_key(vk_a), 2_000_000, 3_600, NoDatum),
      native_out(address.from_verification_key(vk_b), 2_000_000, 1_800, NoDatum),
      native_out(address.from_verification_key(vk_reserve), 2_000_000, 600, NoDatum),
      native_out(
        address.from_verification_key(vk_receipt),
        2_000_000,
        1,
        InlineDatum(as_data(native_receipt())),
      ),
      native_out(
        script_address(),
        91_900_000,
        3_999,
        InlineDatum(as_data(TreasuryDatum { ..native_datum(), spent: 6_000 })),
      ),
    ],
  }
  validate(native_datum(), native_disbursement(), settings(False), own_ref(), tx)
}

test valid_disbursement() {
  validate(datum(), disbursement(), settings(False), own_ref(), valid_tx())
}

test validator_accepts_when_live() {
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(as_data(datum())),
    as_data(Disburse(disbursement())),
    own_ref(),
    valid_tx(),
  )
}

test validator_rejects_when_paused() fail {
  let tx = Transaction {
    ..valid_tx(),
    reference_inputs: [mock_settings_input(True)],
  }
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(as_data(datum())),
    as_data(Disburse(disbursement())),
    own_ref(),
    tx,
  )
}

test validator_rejects_without_settings() fail {
  let tx = Transaction { ..valid_tx(), reference_inputs: [] }
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(as_data(datum())),
    as_data(Disburse(disbursement())),
    own_ref(),
    tx,
  )
}

test accepts_second_template() {
  let d = TreasuryDatum { ..datum(), template: "vendor-payouts" }
  let change = TreasuryDatum { ..d, spent: 30_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    inputs: [
      Input {
        output_reference: own_ref(),
        output: out(script_address(), 100_000_000, InlineDatum(as_data(d))),
      },
    ],
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(
        address.from_verification_key(vk_receipt),
        2_000_000,
        InlineDatum(as_data(ReceiptDatum { ..receipt_datum(), template: "vendor-payouts" })),
      ),
      out(script_address(), 67_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(d, disbursement(), settings(False), own_ref(), tx)
}

test accepts_zero_reserve() {
  let d = TreasuryDatum { ..datum(), reserve_bps: 0 }
  let r = DisbursementRedeemer {
    ..disbursement(),
    entries: [
      Entry { payee: vk_a, amount: 20_000_000, reference: "INV-1" },
      Entry { payee: vk_b, amount: 10_000_000, reference: "INV-2" },
    ],
  }
  let change = TreasuryDatum { ..d, spent: 30_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    inputs: [
      Input {
        output_reference: own_ref(),
        output: out(script_address(), 100_000_000, InlineDatum(as_data(d))),
      },
    ],
    outputs: [
      out(address.from_verification_key(vk_a), 20_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 10_000_000, NoDatum),
      out(
        address.from_verification_key(vk_receipt),
        2_000_000,
        InlineDatum(as_data(ReceiptDatum {
          ..receipt_datum(),
          reserve: 0,
          net: 30_000_000,
        })),
      ),
      out(script_address(), 67_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(d, r, settings(False), own_ref(), tx)
}

test rejects_when_paused() fail {
  validate(datum(), disbursement(), settings(True), own_ref(), valid_tx())
}

test rejects_below_threshold() fail {
  let tx = Transaction { ..valid_tx(), extra_signatories: [council_a] }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_outside_period() fail {
  let tx = Transaction { ..valid_tx(), validity_range: interval.between(2_100, 2_200) }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_over_budget() fail {
  let d = TreasuryDatum { ..datum(), budget: 20_000_000 }
  validate(d, disbursement(), settings(False), own_ref(), valid_tx())
}

test rejects_over_payee_cap() fail {
  let entries = [
    Entry { payee: vk_a, amount: 31_000_000, reference: "INV-1" },
  ]
  let r = DisbursementRedeemer { ..disbursement(), entries }
  validate(datum(), r, settings(False), own_ref(), valid_tx())
}

test rejects_non_allowlisted_payee() fail {
  let entries = [Entry { payee: vk_c, amount: 1_000_000, reference: "INV-3" }]
  let r = DisbursementRedeemer { ..disbursement(), entries }
  validate(datum(), r, settings(False), own_ref(), valid_tx())
}

test rejects_empty_entries() fail {
  let change = datum()
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(
        address.from_verification_key(vk_receipt),
        2_000_000,
        InlineDatum(as_data(ReceiptDatum {
          ..receipt_datum(),
          gross: 0,
          reserve: 0,
          net: 0,
          entry_count: 0,
        })),
      ),
      out(script_address(), 97_900_000, InlineDatum(as_data(change))),
    ],
  }
  let r = DisbursementRedeemer { ..disbursement(), entries: [] }
  validate(datum(), r, settings(False), own_ref(), tx)
}

test rejects_duplicate_payee() fail {
  // With equal amounts the per-entry net check alone would pass a single
  // consolidated payment, so this specifically exercises the uniqueness rule.
  let entries = [
    Entry { payee: vk_a, amount: 10_000_000, reference: "INV-1" },
    Entry { payee: vk_a, amount: 10_000_000, reference: "INV-2" },
  ]
  let r = DisbursementRedeemer { ..disbursement(), entries }
  let change = TreasuryDatum { ..datum(), spent: 20_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 2_000_000, NoDatum),
      out(
        address.from_verification_key(vk_receipt),
        2_000_000,
        InlineDatum(as_data(ReceiptDatum {
          ..receipt_datum(),
          gross: 20_000_000,
          reserve: 2_000_000,
          net: 18_000_000,
          entry_count: 2,
        })),
      ),
      out(script_address(), 77_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(datum(), r, settings(False), own_ref(), tx)
}

test rejects_wrong_purpose() fail {
  let r = DisbursementRedeemer { ..disbursement(), purpose_id: "M3" }
  validate(datum(), r, settings(False), own_ref(), valid_tx())
}

test rejects_wrong_batch_reference() fail {
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(
        address.from_verification_key(vk_receipt),
        2_000_000,
        InlineDatum(as_data(ReceiptDatum { ..receipt_datum(), batch_reference: "OTHER" })),
      ),
      out(
        script_address(),
        67_900_000,
        InlineDatum(as_data(TreasuryDatum { ..datum(), spent: 30_000_000 })),
      ),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_reserve_bps_over_10000() fail {
  let d = TreasuryDatum { ..datum(), reserve_bps: 10_001 }
  validate(d, disbursement(), settings(False), own_ref(), valid_tx())
}

test rejects_wrong_reserve() fail {
  let change = TreasuryDatum { ..datum(), spent: 30_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 2_000_000, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(receipt_datum()))),
      out(script_address(), 68_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_missing_receipt() fail {
  let change = TreasuryDatum { ..datum(), spent: 30_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(script_address(), 69_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_wrong_change_datum() fail {
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(receipt_datum()))),
      out(script_address(), 67_900_000, InlineDatum(as_data(datum()))),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_foreign_asset_in_payout() fail {
  let foreign = assets.from_lovelace(18_000_000)
    |> assets.add(#"99999999999999999999999999999999999999999999999999999999", "X", 1)
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      Output {
        address: address.from_verification_key(vk_a),
        value: foreign,
        datum: NoDatum,
        reference_script: None,
      },
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(receipt_datum()))),
      out(
        script_address(),
        67_900_000,
        InlineDatum(as_data(TreasuryDatum { ..datum(), spent: 30_000_000 })),
      ),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

test rejects_extra_output() fail {
  let change = TreasuryDatum { ..datum(), spent: 30_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(receipt_datum()))),
      out(address.from_verification_key(vk_d), 1_000_000, NoDatum),
      out(script_address(), 66_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}

fn close_tx(spent: Int, range_start: Int, range_end: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own_ref(),
        output: out(
          script_address(),
          100_000_000,
          InlineDatum(as_data(TreasuryDatum { ..datum(), spent })),
        ),
      },
    ],
    outputs: [
      out(address.from_verification_key(vk_c), 99_900_000, NoDatum),
    ],
    fee: 100_000,
    validity_range: interval.between(range_start, range_end),
    extra_signatories: [council_a, council_b],
  }
}

test valid_close_after_budget_exhausted() {
  validate_close(
    TreasuryDatum { ..datum(), spent: 100_000_000 },
    own_ref(),
    close_tx(100_000_000, 1_100, 1_900),
  )
}

test valid_close_after_expiry() {
  validate_close(datum(), own_ref(), close_tx(0, 2_100, 2_200))
}

test close_while_paused() {
  let tx = Transaction {
    ..close_tx(100_000_000, 1_100, 1_900),
    reference_inputs: [mock_settings_input(True)],
  }
  treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(as_data(TreasuryDatum { ..datum(), spent: 100_000_000 })),
    as_data(Close),
    own_ref(),
    tx,
  )
}

test rejects_close_before_expiry() fail {
  validate_close(datum(), own_ref(), close_tx(0, 1_100, 1_900))
}

test rejects_close_below_threshold() fail {
  let tx = Transaction { ..close_tx(100_000_000, 1_100, 1_900), extra_signatories: [council_a] }
  validate_close(TreasuryDatum { ..datum(), spent: 100_000_000 }, own_ref(), tx)
}

test rejects_close_wrong_recovery() fail {
  let tx = Transaction {
    ..close_tx(100_000_000, 1_100, 1_900),
    outputs: [out(address.from_verification_key(vk_d), 99_900_000, NoDatum)],
  }
  validate_close(TreasuryDatum { ..datum(), spent: 100_000_000 }, own_ref(), tx)
}

test rejects_close_fee_over_cap() fail {
  let tx = Transaction { ..close_tx(100_000_000, 1_100, 1_900), fee: 6_000_000 }
  validate_close(TreasuryDatum { ..datum(), spent: 100_000_000 }, own_ref(), tx)
}

test rejects_close_extra_output() fail {
  let tx = Transaction {
    ..close_tx(100_000_000, 1_100, 1_900),
    outputs: [
      out(address.from_verification_key(vk_c), 99_800_000, NoDatum),
      out(address.from_verification_key(vk_d), 100_000, NoDatum),
    ],
  }
  validate_close(TreasuryDatum { ..datum(), spent: 100_000_000 }, own_ref(), tx)
}

test rejects_fee_over_cap() fail {
  let tx = Transaction { ..valid_tx(), fee: 6_000_000 }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}
