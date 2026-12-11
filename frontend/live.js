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

function assetSymbol(denomination, price) {
  if (denomination?.kind === "ada") return "ADA";
  if (price?.symbol) return price.symbol;
  const hex = denomination?.assetName ?? "";
  try {
    const bytes = hex.match(/.{2}/g)?.map((b) => parseInt(b, 16)) ?? [];
    return new TextDecoder().decode(new Uint8Array(bytes)) || "asset";
  } catch {
    return "asset";
  }
}

function fmtUnits(amount, denomination, price) {
  const decimals = denomination?.kind === "ada" ? 6 : price?.decimals ?? 0;
  const value = Number(amount) / 10 ** decimals;
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${assetSymbol(denomination, price)}`;
}

function fmtUsd(amount, denomination, price) {
  if (!price) return "—";
  const decimals = denomination?.kind === "ada" ? 6 : price.decimals ?? 0;
  const value = (Number(amount) / 10 ** decimals) * price.usd;
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function renderRows(treasuries) {
  const body = $("#liveRows");
  body.replaceChildren();
  if (!treasuries.length) {
    const row = document.createElement("tr");
    const td = cell("No treasury UTxOs at the configured address.");
    td.colSpan = 7;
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
    const denom = decoded?.denomination;
    const price = treasury.price ?? null;
    const budget = cell(decoded ? fmtUnits(decoded.budget, denom, price) : "—");
    const spent = cell(decoded ? fmtUnits(decoded.spent, denom, price) : "—");
    const balanceAmount =
      denom?.kind === "ada" ? treasury.lovelace : decoded?.assetAmount ?? 0;
    const balance = cell(fmtUnits(balanceAmount, denom, price));
    const usd = cell(fmtUsd(balanceAmount, denom, price));
    budget.className = "num";
    spent.className = "num";
    balance.className = "num";
    usd.className = "num";
    row.append(budget, spent, balance, usd);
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
    const priced = state.treasuries.filter((t) => t.price && t.decoded);
    const usdTotal = priced.reduce((sum, t) => {
      const denom = t.decoded.denomination;
      const decimals = denom?.kind === "ada" ? 6 : t.price.decimals ?? 0;
      const amount = denom?.kind === "ada" ? BigInt(t.lovelace) : BigInt(t.decoded.assetAmount ?? 0);
      return sum + (Number(amount) / 10 ** decimals) * t.price.usd;
    }, 0);
    $("#liveCount").textContent = String(count);
    $("#liveBalance").textContent = priced.length
      ? `≈ $${usdTotal.toLocaleString("en-US", { maximumFractionDigits: 2 })} across ${count}`
      : `${count} treasury${count === 1 ? "" : "s"}`;
    const receipts = state.receipts ?? [];
    const latestReceipt = receipts[0];
    $("#liveReceipt").textContent = latestReceipt
      ? latestReceipt.decoded
        ? fmtUnits(
            latestReceipt.decoded.net,
            latestReceipt.decoded.denomination,
            null,
          )
        : `${Number(latestReceipt.lovelace) / 1e6} ADA`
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
