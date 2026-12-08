/**
 * The weekly snapshot form. A blank field travels as `null`, the API's "carry
 * the previous value forward" signal, never as zero. Focus trap, Esc and the
 * sheet gesture come from the `.modal-*` classes, so nothing is registered.
 */

import { apiFetch, errorMessage, sendJson } from "./http.js";
import { showErrorToast, showNoticeToast } from "./toast.js";
import { hideOverlay, showOverlay } from "./modals.js";
import {
  escapeHtml,
  parseAmountInput,
  todayIso,
  withBusyButton,
} from "./dom.js";
import {
  formatAmount,
  formatDateDots,
  formatEuro,
  toneClass,
} from "./portfolio-format.js";
import { loadPortfolio } from "./portfolio.js";
import { openPositionModal } from "./portfolio-position.js";

// The open form's prefilled positions: what the delta and total need beyond the DOM.
const positions = new Map();

// Lets re-entering any covered date, not just the newest, warn that it
// replaces; the server upserts silently.
const knownDates = new Set();

let lastSnapshotDate = null;

const CURRENCY_SYMBOLS = new Map([
  ["EUR", "€"],
  ["USD", "$"],
  ["GBP", "£"],
]);

function snapshotElements() {
  const overlay = document.querySelector(
    '[data-el="portfolio-snapshot-modal"]',
  );
  if (!overlay) return null;
  return {
    overlay,
    date: overlay.querySelector('[data-el="snapshot-date"]'),
    hint: overlay.querySelector('[data-el="snapshot-hint"]'),
    rows: overlay.querySelector('[data-el="snapshot-rows"]'),
    total: overlay.querySelector('[data-el="snapshot-total"]'),
    save: overlay.querySelector('[data-el="snapshot-save"]'),
  };
}

/** Signed amount without a currency suffix; the delta column is native. */
function signedNative(value) {
  return `${value < 0 ? "-" : "+"}${formatAmount(Math.abs(value))}`;
}

function currencySymbol(currency) {
  return CURRENCY_SYMBOLS.get(currency) ?? currency;
}

/**
 * The week already recorded on `isoDate` and the newest one before it: what the
 * server keeps or carries forward for a blank row on that date. `snapshots` is
 * ascending.
 */
function readingsFor(position, isoDate) {
  let previous = null;
  let stored = null;
  for (const reading of position.snapshots) {
    if (reading.date < isoDate) previous = reading;
    else if (reading.date === isoDate) stored = reading;
  }
  return { stored, previous };
}

/** What a blank value field records: the week's stored reading, else the carried one. */
function keptReading({ stored, previous }) {
  return stored ?? previous;
}

/**
 * Build one position row. Placeholders and stale marker depend on the chosen
 * date, so `updateRow` fills them in.
 */
function rowHtml(position) {
  const symbol = escapeHtml(currencySymbol(position.currency));
  const name = escapeHtml(position.name);

  // Known limitation: inputmode="decimal" gives iOS a pad without a minus key,
  // so a withdrawal (negative deposit) has to be pasted or entered on desktop.
  return `
    <div class="snapshot-row" data-position-id="${position.id}">
      <span class="snapshot-cell-name">${name}<span class="snapshot-row-currency"> · ${escapeHtml(
        position.currency,
      )}</span><span class="snapshot-row-stale" hidden title="The previous reading was carried forward, not entered — this row compares against a copied value."> · last value carried</span></span>
      <label class="snapshot-input snapshot-cell-value">
        <span class="snapshot-input-prefix" aria-hidden="true">${symbol}</span>
        <input type="text" inputmode="decimal" data-field="value"
               aria-label="${name} value" />
      </label>
      <label class="snapshot-input snapshot-cell-deposit">
        <span class="snapshot-input-prefix" aria-hidden="true">${symbol}</span>
        <input type="text" inputmode="decimal" data-field="deposit"
               aria-label="${name} deposit" />
      </label>
      <span class="snapshot-cell-delta"></span>
    </div>
  `;
}

function rowsHtml(depots) {
  return depots
    .map((depot) => {
      const rows = depot.positions.map(rowHtml).join("");
      return `<div class="snapshot-depot">${escapeHtml(depot.name)}</div>${rows}`;
    })
    .join("");
}

function rowElements(row) {
  return {
    position: positions.get(Number(row.dataset.positionId)),
    valueInput: row.querySelector('[data-field="value"]'),
    depositInput: row.querySelector('[data-field="deposit"]'),
    delta: row.querySelector(".snapshot-cell-delta"),
    stale: row.querySelector(".snapshot-row-stale"),
  };
}

/** The readings for the date currently chosen in the form. */
function readingsForChosenDate(position) {
  return readingsFor(position, snapshotElements().date.value);
}

/**
 * Recompute one row against the chosen date. The placeholders are what a blank
 * field records; the delta, `value − previous − deposit`, matches the backend's
 * `week_delta`, so a deposit never reads as a gain.
 */
function updateRow(row) {
  const { position, valueInput, depositInput, delta, stale } = rowElements(row);
  if (!position) return;

  const { stored, previous } = readingsForChosenDate(position);
  const kept = keptReading({ stored, previous });
  valueInput.placeholder = kept ? formatAmount(kept.value) : "";
  // A blank deposit on a recorded week keeps the stored one, as on the server.
  depositInput.placeholder = stored ? formatAmount(stored.deposit) : "0.00";
  stale.hidden = !previous?.carried;

  const value = parseAmountInput(valueInput.value);
  const deposit = parseAmountInput(depositInput.value);
  valueInput.classList.toggle("is-invalid", Number.isNaN(value));
  depositInput.classList.toggle("is-invalid", Number.isNaN(deposit));

  delta.classList.remove("is-gain", "is-loss");
  delta.classList.toggle("is-carried", value === null && deposit === null);

  if (Number.isNaN(value) || Number.isNaN(deposit)) {
    delta.textContent = "—";
    return;
  }
  if (value === null && deposit === null) {
    if (stored) delta.textContent = "unchanged";
    else delta.textContent = previous ? "carried" : "—";
    return;
  }
  // Only a deposit typed: the server still records the kept value with it.
  if (value === null && !kept) {
    delta.textContent = "—";
    return;
  }

  const recorded = value ?? kept.value;
  const moved =
    recorded - (previous?.value ?? 0) - (deposit ?? stored?.deposit ?? 0);
  delta.textContent = signedNative(moved);
  const tone = toneClass(moved);
  if (tone) delta.classList.add(tone);
}

/**
 * Recompute the footer total the portfolio will be worth once saved. A blank row
 * counts the value it keeps or carries, at that reading's FX rate, as the server
 * does.
 */
function updateTotal() {
  const { rows, total } = snapshotElements();
  let sum = 0;

  for (const row of rows.querySelectorAll(".snapshot-row")) {
    const { position, valueInput } = rowElements(row);
    if (!position) continue;
    const kept = keptReading(readingsForChosenDate(position));
    const value = parseAmountInput(valueInput.value);
    const effective =
      value === null || Number.isNaN(value) ? kept?.value : value;
    sum += (effective ?? 0) / (kept?.fx_rate ?? 1);
  }

  total.textContent = formatEuro(sum);
}

function baseHint() {
  if (!lastSnapshotDate)
    return "Leave a field empty to carry the previous value forward.";
  return `Last snapshot ${formatDateDots(
    lastSnapshotDate,
  )} · leave a field empty to carry the previous value forward.`;
}

/**
 * Warn, without blocking, when the chosen date already has a snapshot: replacing
 * a week is usually intended, so no confirm dialog.
 */
function syncDateHint() {
  const { date, hint, save } = snapshotElements();
  const replaces = knownDates.has(date.value);

  hint.classList.toggle("is-warning", replaces);
  hint.textContent = replaces
    ? `A snapshot for ${formatDateDots(date.value)} already exists — saving replaces it.`
    : baseHint();
  save.textContent = replaces ? "Replace snapshot" : "Save snapshot";
}

/** The earlier of two ISO dates; they compare correctly as strings. */
function minIso(first, second) {
  return first < second ? first : second;
}

/** What has been entered so far: the date and each row's raw field text. */
function captureEntries() {
  const { date, rows } = snapshotElements();
  const fields = new Map();
  rows.querySelectorAll(".snapshot-row").forEach((row) => {
    const { valueInput, depositInput } = rowElements(row);
    fields.set(row.dataset.positionId, {
      value: valueInput.value,
      deposit: depositInput.value,
    });
  });
  return { date: date.value, fields };
}

/** Put captured field text back into the rows that still exist. */
function restoreFields(fields) {
  const { rows } = snapshotElements();
  rows.querySelectorAll(".snapshot-row").forEach((row) => {
    const entered = fields.get(row.dataset.positionId);
    if (!entered) return;
    const { valueInput, depositInput } = rowElements(row);
    valueInput.value = entered.value;
    depositInput.value = entered.deposit;
  });
}

/**
 * Take over a prefill payload and return how many positions it holds. `entries`
 * from a reload of the open form win over the suggestion while still valid.
 */
function applyPrefill(payload, entries = null) {
  const { date, rows } = snapshotElements();

  positions.clear();
  knownDates.clear();
  lastSnapshotDate = payload.last_snapshot_date;
  payload.snapshot_dates.forEach((snapshotDate) =>
    knownDates.add(snapshotDate),
  );

  const depots = payload.depots.filter((depot) => depot.positions.length > 0);
  depots.forEach((depot) => {
    depot.positions.forEach((position) => {
      positions.set(position.id, position);
    });
  });

  rows.innerHTML = rowsHtml(depots);

  // The POST checks against the server's date, which may lag the browser's.
  const today = minIso(payload.today, todayIso());
  date.max = today;
  const keepsDate = Boolean(entries?.date) && entries.date <= today;
  date.value = keepsDate ? entries.date : minIso(payload.suggested_date, today);
  if (entries) restoreFields(entries.fields);

  syncRows();
  return positions.size;
}

/** Re-derive every row, the total and the hint, e.g. after the date changed. */
function syncRows() {
  const { rows } = snapshotElements();
  rows.querySelectorAll(".snapshot-row").forEach(updateRow);
  updateTotal();
  syncDateHint();
}

/**
 * Load the prefill; with no positions, hand over to the position dialog.
 * `keepEntries` reloads the open form without losing what was entered.
 */
async function loadPrefill({ keepEntries = false } = {}) {
  const { rows } = snapshotElements();
  // Captured before the spinner replaces the rows they live in.
  const entries = keepEntries ? captureEntries() : null;
  rows.innerHTML =
    '<div class="snapshot-loading"><div class="spinner"></div></div>';

  try {
    const response = await apiFetch("/api/portfolio/snapshot/new");
    if (!response.ok) throw new Error(`Prefill failed: ${response.status}`);
    const count = applyPrefill(await response.json(), entries);
    if (count === 0) {
      closeSnapshotModal();
      openPositionModal();
    }
  } catch (error) {
    console.error("Error loading snapshot prefill:", error);
    closeSnapshotModal();
    showErrorToast("Failed to load positions");
  }
}

/** Open the dialog first, so focus and the spinner land inside it, then fill it. */
export function openSnapshotModal() {
  const elements = snapshotElements();
  if (!elements) return;
  showOverlay(elements.overlay);
  loadPrefill();
}

/** Close the dialog and drop the rows, so a stale list cannot flash. */
export function closeSnapshotModal() {
  const elements = snapshotElements();
  if (!elements) return;
  hideOverlay(elements.overlay);
  elements.rows.innerHTML = "";
  positions.clear();
}

/**
 * Collect the entered rows, or report the first unreadable field. A first
 * snapshot needs a value, caught here so the field can be named.
 */
function collectRows() {
  const { rows } = snapshotElements();

  const payload = [];
  for (const row of rows.querySelectorAll(".snapshot-row")) {
    const { position, valueInput, depositInput } = rowElements(row);
    if (!position) continue;

    const value = parseAmountInput(valueInput.value);
    const deposit = parseAmountInput(depositInput.value);
    if (Number.isNaN(value))
      return { error: "Enter a valid value", field: valueInput };
    if (Number.isNaN(deposit))
      return { error: "Enter a valid deposit", field: depositInput };
    const { stored, previous } = readingsForChosenDate(position);
    if (value === null && !stored && !previous)
      return {
        error: `${position.name} needs a value for its first snapshot`,
        field: valueInput,
      };

    payload.push({ position_id: position.id, value, deposit });
  }
  return { rows: payload };
}

/**
 * Post the form, then reload the view. No optimistic patch: it would duplicate
 * the server's gain arithmetic on the client.
 */
async function saveSnapshot() {
  const { date, save } = snapshotElements();
  if (!date.value) {
    showErrorToast("Pick a date");
    date.focus();
    return;
  }

  const collected = collectRows();
  if (collected.error) {
    showErrorToast(collected.error);
    collected.field.focus();
    return;
  }
  if (collected.rows.length === 0) {
    showErrorToast("No positions to record");
    return;
  }

  await withBusyButton(save, async () => {
    try {
      const response = await sendJson("/api/portfolio/snapshot", "POST", {
        date: date.value,
        rows: collected.rows,
      });
      if (!response.ok) {
        // The dialog stays open; the message names the offending row.
        showErrorToast(await errorMessage(response, "Failed to save snapshot"));
        return;
      }
      closeSnapshotModal();
      await loadPortfolio();
      showNoticeToast("Snapshot saved");
    } catch (error) {
      console.error("Error saving snapshot:", error);
      showErrorToast("Failed to save snapshot");
    }
  });
}

/** Wire the dialog and its triggers; the rows are delegated as they render per open. */
export function setupSnapshotListeners() {
  const elements = snapshotElements();
  if (!elements) return;
  const { overlay, date, rows } = elements;

  document
    .querySelectorAll('[data-action="open-snapshot"]')
    .forEach((button) => button.addEventListener("click", openSnapshotModal));

  overlay
    .querySelector(".modal-close")
    .addEventListener("click", closeSnapshotModal);
  overlay
    .querySelector('[data-action="cancel"]')
    .addEventListener("click", closeSnapshotModal);
  overlay
    .querySelector('[data-action="save-snapshot"]')
    .addEventListener("click", saveSnapshot);

  // Reloads the prefill so a new position appears in the open form.
  overlay
    .querySelector('[data-action="add-position"]')
    .addEventListener("click", () =>
      openPositionModal({
        onSaved: () => loadPrefill({ keepEntries: true }),
      }),
    );

  rows.addEventListener("input", (event) => {
    const row = event.target.closest(".snapshot-row");
    if (!row) return;
    updateRow(row);
    updateTotal();
  });

  date.addEventListener("input", syncRows);
  date.addEventListener("change", syncRows);
}
