(() => {
const $ = (sel) => document.querySelector(sel);
const fmtAda = (lovelace) => {
  const value = Number(lovelace) / 1_000_000;
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 2 })} ADA`;
};

function cell(text) {
  const td = document.createElement("td");
  td.textContent = text;
  return td;
}

function renderRows(treasuries) {
  const body = $("#liveRows");
  body.replaceChildren();
  if (!treasuries.length) {
    const row = document.createElement("tr");
    const td = cell("No treasury UTxOs at the configured address.");
    td.colSpan = 6;
    row.appendChild(td);
    body.appendChild(row);
    return;
  }
  for (const treasury of treasuries) {
    const decoded = treasury.decoded;
    const row = document.createElement("tr");
    row.appendChild(cell(decoded?.programId ?? "—"));
    row.appendChild(cell(decoded?.purposeId ?? "—"));
    row.appendChild(cell(decoded?.template ?? "—"));
    const budget = cell(decoded ? fmtAda(decoded.budget) : "—");
    const spent = cell(decoded ? fmtAda(decoded.spent) : "—");
    const balance = cell(fmtAda(treasury.lovelace));
    budget.className = "num";
    spent.className = "num";
    balance.className = "num";
    row.append(budget, spent, balance);
    body.appendChild(row);
  }
}

async function loadLive() {
  const summary = $("#liveSummary");
  const error = $("#liveError");
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    const state = await response.json();
    if (!state.configured) {
      summary.textContent = state.reason ?? "Preprod mode is not configured.";
      $("#livePause").textContent = "Demo";
      $("#liveCount").textContent = "0";
      $("#liveReceipt").textContent = "—";
      renderRows([]);
      return;
    }
    const paused = state.settings?.paused;
    $("#livePause").textContent = paused === undefined ? "Unknown" : paused ? "Paused" : "Active";
    $("#livePauseNote").textContent = state.settings
      ? `Settings ${state.settings.txHash?.slice(0, 10) ?? ""}…`
      : "No Settings UTxO found";
    const count = state.treasuries.length;
    const balance = state.treasuries.reduce((sum, t) => sum + BigInt(t.lovelace), 0n);
    $("#liveCount").textContent = String(count);
    $("#liveBalance").textContent = `${fmtAda(balance)} total`;
    const receipts = state.receipts ?? [];
    $("#liveReceipt").textContent = receipts.length
      ? fmtAda(receipts[0].decoded?.net ?? receipts[0].lovelace)
      : "—";
    $("#liveReceiptNote").textContent = receipts.length
      ? `${receipts.length} receipt${receipts.length === 1 ? "" : "s"} on preprod`
      : "No receipt UTxOs at the configured addresses";
    summary.textContent = count
      ? "Read-only view of the deployed treasury, its policy state, and its receipts."
      : "Settings is reachable; no treasury UTxO at the configured address yet.";
    renderRows(state.treasuries);
    if (state.errors?.length) {
      error.hidden = false;
      error.textContent = state.errors.join(" · ");
    }
  } catch (err) {
    summary.textContent = "Could not read preprod.";
    error.hidden = false;
    error.textContent = String(err);
    renderRows([]);
  }
}

loadLive();
})();
