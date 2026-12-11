const TEMPLATES = {
  "grant-payroll": {
    label: "Grant payroll",
    note: "Milestone-gated contributor payroll for a funded grant.",
    programLabel: "Grant",
    purposeLabel: "Milestone",
    program: "GR-2026-012",
    purpose: "M2 · Protocol launch",
    period: "Dec 15 – Jan 14",
    batchTitle: "December cycle",
    budget: 120000,
    spent: 42500,
    remaining: 77500,
    reserveHeld: 8500,
    cap: 12000,
    reserveBps: 1000,
    allowlist: 8,
    rows: [
      { name: "Amina Yusuf", reference: "Milestone M2", wallet: "addr1q…8f2a", amount: 8500 },
      { name: "Tunde Adeyemi", reference: "Milestone M2", wallet: "addr1q…3c7d", amount: 7200 },
      { name: "Priya Nair", reference: "Milestone M2", wallet: "addr1q…9b1e", amount: 6400 },
      { name: "Chidi Eze", reference: "Milestone M2", wallet: "addr1q…2d4f", amount: 5800 },
      { name: "Laila Mansour", reference: "Milestone M2", wallet: "addr1q…7a6c", amount: 4900 },
      { name: "Noah Kim", reference: "Milestone M2", wallet: "addr1q…5e8b", amount: 4200 },
      { name: "Fatima Bello", reference: "Milestone M2", wallet: "addr1q…1c3a", amount: 3600 },
      { name: "Emeka Obi", reference: "Milestone M2", wallet: "addr1q…6f9d", amount: 2900 },
    ],
  },
  "vendor-payouts": {
    label: "Vendor payouts",
    note: "Invoice batches to approved vendors, with a reserve for disputes.",
    programLabel: "Programme",
    purposeLabel: "Invoice batch",
    program: "OPS-2026-Q4",
    purpose: "IB-12 · November invoices",
    period: "Nov 1 – Nov 30",
    batchTitle: "November vendor batch",
    budget: 240000,
    spent: 90000,
    remaining: 150000,
    reserveHeld: 6000,
    cap: 20000,
    reserveBps: 500,
    allowlist: 8,
    rows: [
      { name: "Northstar Security", reference: "INV-1042", wallet: "addr1q…a1c4", amount: 18000 },
      { name: "Ledgerline Infra", reference: "INV-1043", wallet: "addr1q…b2d5", amount: 15500 },
      { name: "Studio Meridian", reference: "INV-1044", wallet: "addr1q…c3e6", amount: 12200 },
      { name: "Harbor Legal", reference: "INV-1045", wallet: "addr1q…d4f7", amount: 9800 },
      { name: "Kite Analytics", reference: "INV-1046", wallet: "addr1q…e5a8", amount: 7600 },
      { name: "Mosaic Design", reference: "INV-1047", wallet: "addr1q…f6b9", amount: 5400 },
      { name: "Relay Comms", reference: "INV-1048", wallet: "addr1q…a7c0", amount: 4200 },
      { name: "Tandem Support", reference: "INV-1049", wallet: "addr1q…b8d1", amount: 3100 },
    ],
  },
  "dao-payroll": {
    label: "DAO payroll",
    note: "Recurring contributor pay from a DAO treasury.",
    programLabel: "DAO",
    purposeLabel: "Pay cycle",
    program: "DAO-CORE",
    purpose: "2026-12 · December",
    period: "Dec 1 – Dec 31",
    batchTitle: "December contributor cycle",
    budget: 90000,
    spent: 30000,
    remaining: 60000,
    reserveHeld: 4200,
    cap: 9000,
    reserveBps: 800,
    allowlist: 8,
    rows: [
      { name: "Ari Mensah", reference: "Core · December", wallet: "addr1q…c9e2", amount: 7800 },
      { name: "Bea Okafor", reference: "Core · December", wallet: "addr1q…d0f3", amount: 7200 },
      { name: "Cal Nakamura", reference: "Core · December", wallet: "addr1q…e1a4", amount: 6600 },
      { name: "Dara Singh", reference: "Core · December", wallet: "addr1q…f2b5", amount: 5900 },
      { name: "Eli Petrov", reference: "Core · December", wallet: "addr1q…a3c6", amount: 5200 },
      { name: "Fay Adebayo", reference: "Core · December", wallet: "addr1q…b4d7", amount: 4600 },
      { name: "Gus Ferreira", reference: "Core · December", wallet: "addr1q…c5e8", amount: 3900 },
      { name: "Hana Sato", reference: "Core · December", wallet: "addr1q…d6f9", amount: 3200 },
    ],
  },
};

const SIGNER_THRESHOLD = 2;

const state = {
  template: "grant-payroll",
  rows: [],
  signed: new Set(["amina"]),
  executed: false,
  txHash: "4b7e…c902",
  manifestHash: "9f2c…7a41",
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const fmt = (n) => Number(n).toLocaleString("en-US");
const tpl = () => TEMPLATES[state.template];

function rowReserve(amount, bps) {
  return Math.round((amount * bps) / 10000);
}

function totals() {
  const current = tpl();
  const rows = state.rows.filter((r) => r.valid);
  const gross = rows.reduce((sum, r) => sum + r.amount, 0);
  // The contract withholds reserve per entry, not from the batch total.
  const reserve = rows.reduce(
    (sum, r) => sum + rowReserve(r.amount, current.reserveBps),
    0,
  );
  return {
    gross,
    reserve,
    net: gross - reserve,
    remaining: current.remaining - gross,
  };
}

function statusCell(row) {
  const span = document.createElement("span");
  span.className = `status${row.valid ? "" : " is-error"}`;
  span.textContent = row.reason;
  return span;
}

function renderRows() {
  const tbody = $("#payrollRows");
  tbody.replaceChildren();
  state.rows.forEach((row) => {
    const tr = document.createElement("tr");
    [row.name, row.reference, row.wallet, fmt(row.amount)].forEach((value, index) => {
      const td = document.createElement("td");
      if (index === 3) td.className = "num";
      td.textContent = value;
      tr.appendChild(td);
    });
    const td = document.createElement("td");
    td.appendChild(statusCell(row));
    tr.appendChild(td);
    tbody.appendChild(tr);
  });

  const t = totals();
  const totalsEls = $$(".payroll-totals strong");
  if (totalsEls.length === 4) {
    totalsEls[0].textContent = `${fmt(t.gross)} ADA`;
    totalsEls[1].textContent = `${fmt(t.reserve)} ADA`;
    totalsEls[2].textContent = `${fmt(t.net)} ADA`;
    totalsEls[3].textContent = `${fmt(t.remaining)} ADA`;
  }
  $("#batchSummary").textContent =
    `${state.rows.length} payees · gross ${fmt(t.gross)} ADA · reserve ${fmt(t.reserve)} ADA`;
}

function setValidationHead(text) {
  const el = $("#validation");
  const head = $(".validation-head", el);
  const dot = document.createElement("span");
  dot.className = "validation-dot";
  head.replaceChildren(dot, document.createTextNode(` ${text}`));
}

function validate() {
  const current = tpl();
  const wallets = new Map();
  state.rows.forEach((row) => {
    const key = row.wallet.trim().toLowerCase();
    wallets.set(key, (wallets.get(key) || 0) + 1);
  });

  state.rows.forEach((row) => {
    if (row.amount <= 0) {
      row.valid = false;
      row.reason = "Bad amount";
    } else if (row.amount > current.cap) {
      row.valid = false;
      row.reason = "Over cap";
    } else if (wallets.get(row.wallet.trim().toLowerCase()) > 1) {
      row.valid = false;
      row.reason = "Duplicate";
    } else if (
      row.fromCsv &&
      !/^(addr1|addr_test1)[0-9a-z]{20,}$/.test(row.wallet.trim())
    ) {
      row.valid = false;
      row.reason = "Bad address";
    } else {
      row.valid = true;
      row.reason = "Valid";
    }
  });

  const gross = state.rows.reduce((sum, r) => sum + r.amount, 0);
  const reserve = state.rows.reduce(
    (sum, r) => sum + rowReserve(r.amount, current.reserveBps),
    0,
  );
  const invalid = state.rows.filter((r) => !r.valid).length;
  // Budget is a gross cap: reserve is withheld from gross, not added to it.
  const overBudget = gross > current.remaining;
  const el = $("#validation");
  el.classList.toggle("is-invalid", invalid > 0 || overBudget);
  if (invalid === 0 && !overBudget) {
    setValidationHead(`All ${state.rows.length} rows pass the policy`);
  } else if (overBudget) {
    setValidationHead("Gross exceeds the remaining budget");
  } else {
    setValidationHead(
      `${invalid} row${invalid === 1 ? "" : "s"} ${invalid === 1 ? "needs" : "need"} review`,
    );
  }
  renderRows();
  updateProgress();
  return invalid === 0 && !overBudget;
}

function renderSigners() {
  const count = Math.min(state.signed.size, SIGNER_THRESHOLD);
  $("#sigTabCount").textContent = `${count}/${SIGNER_THRESHOLD}`;
  $("#progressLabel").textContent = `${count} of ${SIGNER_THRESHOLD} signatures collected`;
  $("#progressFill").style.width = `${Math.min(100, (count / SIGNER_THRESHOLD) * 100)}%`;
  const exec = $("#executePayroll");
  exec.disabled = count < SIGNER_THRESHOLD || state.executed;
  $("#executeHint").textContent = state.executed
    ? "Batch executed"
    : count < SIGNER_THRESHOLD
      ? "One more signature required"
      : "Ready to execute";
  $$(".signer").forEach((card) => {
    const key = card.dataset.signer;
    const signed = state.signed.has(key);
    card.classList.toggle("is-signed", signed);
    $(".signer-button", card).textContent = signed ? "Signed" : "Sign";
  });
}

function updateProgress() {
  renderSigners();
}

function setTab(name) {
  $$(".tab").forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
  });
  $$(".app-panel").forEach((panel) => {
    panel.classList.toggle("is-active", panel.id === `panel-${name}`);
  });
}

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("is-visible");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("is-visible"), 2600);
}

async function sha256(text) {
  try {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  }
}

function shortHash(hash) {
  return `${hash.slice(0, 4)}…${hash.slice(-4)}`;
}

function applyTemplate() {
  const current = tpl();
  $("#templateNote").textContent = current.note;
  $("#labelProgram").textContent = current.programLabel;
  $("#labelPurpose").textContent = current.purposeLabel;
  $("#mandateProgram").textContent = current.program;
  $("#mandatePurpose").textContent = current.purpose;
  $("#mandateTemplate").textContent = current.label;
  $("#mandatePeriod").textContent = current.period;
  $("#mandateBudget").textContent = `${fmt(current.budget)} ADA`;
  $("#mandateCap").textContent = `${fmt(current.cap)} ADA`;
  $("#mandateReserve").textContent = `${current.reserveBps / 100}%`;
  $("#mandateSigners").textContent = `${SIGNER_THRESHOLD} of 3 council`;
  $("#mandateAllowlist").textContent = `${current.allowlist} payees`;
  $(".app-grant").textContent = current.program;
  $("#batchTitle").textContent = current.batchTitle;
  $("#approvalDetail").textContent =
    `Net pending · reserve pending · ${current.program} ${current.purpose.split(" · ")[0]}`;

  const summary = $$(".app-summary .summary-card strong");
  if (summary.length === 4) {
    summary[0].innerHTML = `${fmt(current.budget)} <small>ADA</small>`;
    summary[1].innerHTML = `${fmt(current.spent)} <small>ADA</small>`;
    summary[2].innerHTML = `${fmt(current.remaining)} <small>ADA</small>`;
    summary[3].innerHTML = `${fmt(current.reserveHeld)} <small>ADA</small>`;
  }

  $$(".template").forEach((button) => {
    const active = button.dataset.template === state.template;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", active ? "true" : "false");
  });

  $("#receiptTemplate").textContent = current.label;
  $("#receiptGrant").textContent = `${current.program} · ${current.purpose.split(" · ")[0]}`;
}

function loadSample(announce = true) {
  const current = tpl();
  state.rows = current.rows.map((row) => ({ ...row, valid: true, reason: "Valid" }));
  state.executed = false;
  state.signed = new Set(["amina"]);
  renderRows();
  validate();
  renderSigners();
  if (announce) toast(`${current.label} sample loaded`);
}

function switchTemplate(name) {
  if (!TEMPLATES[name] || state.template === name) return;
  state.template = name;
  applyTemplate();
  loadSample(false);
  setTab("mandate");
  toast(`${tpl().label} template loaded`);
}

async function execute() {
  if (state.signed.size < SIGNER_THRESHOLD || state.executed) return;
  const current = tpl();
  const t = totals();
  const manifest = JSON.stringify({
    template: current.label,
    program: current.program,
    purpose: current.purpose,
    payees: state.rows.map((r) => ({
      name: r.name,
      reference: r.reference,
      wallet: r.wallet,
      amount: r.amount,
    })),
    gross: t.gross,
    reserve: t.reserve,
    net: t.net,
  });
  const fullHash = await sha256(manifest);
  const tx = await sha256(`${fullHash}:${Date.now()}`);
  state.manifestHash = shortHash(fullHash);
  state.txHash = shortHash(tx);
  state.executed = true;

  $("#receiptNet").textContent = fmt(t.net);
  $("#receiptGross").textContent = `${fmt(t.gross)} ADA`;
  $("#receiptReserve").textContent = `${fmt(t.reserve)} ADA`;
  $("#receiptCount").textContent = state.rows.length;
  $("#receiptSigners").textContent = `${SIGNER_THRESHOLD} of 3`;
  $("#receiptTemplate").textContent = current.label;
  $("#receiptTx").textContent = state.txHash;
  $("#receiptHash").textContent = state.manifestHash;
  $("#receiptStatus").textContent = "Sample";
  $("#sigTabCount").textContent = `${SIGNER_THRESHOLD}/${SIGNER_THRESHOLD}`;
  $("#approvalSummary").textContent = `${state.rows.length} payouts · ${fmt(t.gross)} ADA`;
  $("#approvalDetail").textContent =
    `Net ${fmt(t.net)} ADA · reserve ${fmt(t.reserve)} ADA · ${current.program} ${current.purpose.split(" · ")[0]}`;

  renderSigners();
  setTab("receipt");
  toast("Sample batch executed — receipt preview");
}

function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return [];
  const start = /name|payee|contributor|vendor/i.test(lines[0]) ? 1 : 0;
  return lines.slice(start, start + 500).map((line) => {
    const [name, reference, wallet, amount] = parseCsvLine(line);
    return {
      name: name || "Unnamed payee",
      reference: reference || "—",
      wallet: wallet || "addr1q…",
      amount: Math.max(0, Number(amount) || 0),
      valid: true,
      reason: "Valid",
      fromCsv: true,
    };
  });
}

function downloadReceipt() {
  const current = tpl();
  const t = totals();
  const data = {
    protocol: "Tabularius",
    receipt_type: current.label.toLowerCase().replaceAll(" ", "_"),
    template: state.template,
    program_id: current.program,
    purpose_id: current.purpose.split(" · ")[0],
    period: current.period,
    gross_ada: t.gross,
    reserve_ada: t.reserve,
    net_ada: t.net,
    payees: state.rows.map((r) => ({
      name: r.name,
      reference: r.reference,
      wallet: r.wallet,
      amount_ada: r.amount,
    })),
    signers: [...state.signed],
    threshold: SIGNER_THRESHOLD,
    manifest_hash: state.manifestHash,
    tx_hash: state.txHash,
    sample: true,
    verified: false,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const slug = `${current.program}-${current.purpose.split(" · ")[0]}`.replace(/[^a-zA-Z0-9-]/g, "-");
  a.download = `tabularius-receipt-${slug}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast("Receipt downloaded");
}

function copyLink() {
  const value = state.manifestHash;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(
      () => toast("Manifest hash copied"),
      () => toast(value),
    );
  } else {
    toast(value);
  }
}

// Tabs
$$(".tab").forEach((tab) => {
  tab.addEventListener("click", () => setTab(tab.dataset.tab));
});

// Template switch
$$(".template").forEach((button) => {
  button.addEventListener("click", () => switchTemplate(button.dataset.template));
});

// Deep links to the receipt/audit sections
$$('a[href="#receipt"]').forEach((a) => {
  a.addEventListener("click", (event) => {
    event.preventDefault();
    setTab("receipt");
    $("#app").scrollIntoView({ behavior: "smooth", block: "start" });
  });
});

// Batch actions
$("#loadSample").addEventListener("click", () => loadSample());
$("#validatePayroll").addEventListener("click", () => {
  const ok = validate();
  toast(ok ? "Batch validates against the policy" : "Fix the highlighted rows");
});
$("#toSignatures").addEventListener("click", () => {
  if (validate()) setTab("signatures");
});
$("#csvFile").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  const rows = parseCsv(text);
  if (!rows.length) {
    toast("No rows found in that CSV");
    return;
  }
  if (rows.length >= 500) {
    toast("Batch capped at 500 rows");
  } else {
    toast(`Loaded ${rows.length} payees`);
  }
  state.rows = rows;
  state.executed = false;
  state.signed = new Set(["amina"]);
  validate();
  renderSigners();
});

// Signers
$$(".signer").forEach((card) => {
  $(".signer-button", card).addEventListener("click", () => {
    if (state.executed) return;
    const key = card.dataset.signer;
    if (state.signed.has(key)) {
      state.signed.delete(key);
    } else {
      state.signed.add(key);
    }
    renderSigners();
  });
});
$("#executePayroll").addEventListener("click", execute);

// Receipt actions
$("#downloadReceipt").addEventListener("click", downloadReceipt);
$("#copyLink").addEventListener("click", copyLink);
$("#printReceipt").addEventListener("click", () => window.print());

// Init
applyTemplate();
loadSample(false);
