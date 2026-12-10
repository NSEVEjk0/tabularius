use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets
use cardano/address
use cardano/assets.{AssetName, PolicyId}
use contracts_library/smart_wallet/checks
use protocol_settings.{ProtocolSettings}
use helpers.{mock_settings_input}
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

fn is_payee(credential: Credential, allowlist: List<VerificationKeyHash>) -> Bool {
  when credential is {
    VerificationKey(hash) -> list.any(allowlist, fn(allowed) { allowed == hash })
    Script(_) -> False
  }
}

fn paid_to(tx: Transaction, payee: VerificationKeyHash) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) {
    when output_credential(output) is {
      VerificationKey(hash) ->
        if hash == payee {
          acc + assets.lovelace_of(output.value)
        } else {
          acc
        }
      Script(_) -> acc
    }
  })
}

fn paid_to_credential(tx: Transaction, credential: Credential) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) {
    if output_credential(output) == credential {
      acc + assets.lovelace_of(output.value)
    } else {
      acc
    }
  })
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

fn output_allowed(output: Output, datum: TreasuryDatum, own_address: Address) -> Bool {
  let credential = output_credential(output)
  output.address == own_address
    || credential == datum.reserve_credential
    || credential == datum.receipt_credential
    || is_payee(credential, datum.payees)
}

fn sum_lovelace_outputs(tx: Transaction) -> Int {
  list.foldl(tx.outputs, 0, fn(output, acc) { acc + assets.lovelace_of(output.value) })
}

fn sum_lovelace_inputs(tx: Transaction) -> Int {
  list.foldl(tx.inputs, 0, fn(input, acc) { acc + assets.lovelace_of(input.output.value) })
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
    && list.length(disbursement.entries) > 0
    && distinct_payees(disbursement.entries)
    && list.all(disbursement.entries, fn(entry) {
      entry.amount > 0
        && entry.amount <= datum.per_payee_cap
        && list.any(datum.payees, fn(allowed) { allowed == entry.payee })
    })
    && disbursement.purpose_id == datum.purpose_id
    && list.all(disbursement.entries, fn(entry) {
      paid_to(tx, entry.payee) == net_for(entry.amount, datum.reserve_bps)
    })
    && paid_to_credential(tx, datum.reserve_credential) == reserve
    && paid_to_credential(tx, datum.receipt_credential) == datum.receipt_lovelace
    && list.all(tx.outputs, fn(output) { output_allowed(output, datum, own_address) })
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
      },
    )
    && sum_lovelace_inputs(tx) == sum_lovelace_outputs(tx) + tx.fee

}

validator treasury(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(datum_opt: Option<Data>, redeemer: Data, own_ref: OutputReference, tx: Transaction) {
    expect Some(raw_datum) = datum_opt
    expect datum: TreasuryDatum = raw_datum
    expect disbursement: DisbursementRedeemer = redeemer
    let settings = protocol_settings.read(tx, settings_policy, settings_token_name)
    validate(datum, disbursement, settings, own_ref, tx)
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
    payees: [vk_a, vk_b],
    reserve_bps: 1_000,
    reserve_credential: VerificationKey(vk_reserve),
    receipt_credential: VerificationKey(vk_receipt),
    receipt_lovelace: 2_000_000,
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

test valid_disbursement() {
  validate(datum(), disbursement(), settings(False), own_ref(), valid_tx())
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

test rejects_extra_output() fail {
  let change = TreasuryDatum { ..datum(), spent: 30_000_000 }
  let tx = Transaction {
    ..valid_tx(),
    outputs: [
      out(address.from_verification_key(vk_a), 18_000_000, NoDatum),
      out(address.from_verification_key(vk_b), 9_000_000, NoDatum),
      out(address.from_verification_key(vk_reserve), 3_000_000, NoDatum),
      out(address.from_verification_key(vk_receipt), 2_000_000, InlineDatum(as_data(receipt_datum()))),
      out(address.from_verification_key(vk_c), 1_000_000, NoDatum),
      out(script_address(), 66_900_000, InlineDatum(as_data(change))),
    ],
  }
  validate(datum(), disbursement(), settings(False), own_ref(), tx)
}
