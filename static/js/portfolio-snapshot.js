/**
 * The weekly snapshot form. A blank field travels as `null`, the API's "carry
 * the previous value forward" signal, never as zero. Focus trap, Esc and the
 * sheet gesture come from the `.modal-*` classes, so nothing is registered.
 */

import { apiFetch, errorMessage, sendJson } from "./http.js";
import { showErrorToast, showNoticeToast } from "./toast.js";
import { hideOverlay, showOverlay } from "./modals.js";
import { escapeHtml, parseAmountInput, todayIso } from "./dom.js";
import {
  formatAmount,
  formatDateDots,
  formatEuro,
  toneClass,
} from "./portfolio-format.js";
import { loadPortfolio } from "./portfolio.js";
import { openPositionModal } from "./portfolio-position.js";

// The open form's prefilled positions, each with its `stored` and `previous`
// reading on the chosen date: what the delta and total need beyond the DOM.
const positions = new Map();

// Whether the chosen date already has a snapshot, so the form can warn that
// saving replaces it; the server upserts silently.
let replaces = false;

let lastSnapshotDate = null;

// The date whose readings were asked for last; an answer for any other is stale.
let requestedDate = null;

// The date the rows' readings belong to; anything else must not be saved.
let readingsDate = null;

// Settles once the readings for the chosen date are in; saving waits for it.
let pendingReadings = Promise.resolve();

// Numbers the latest readings request. A reload can ask twice for the same
// date, so only the request `pendingReadings` waits on may answer or report.
let readingsRequest = 0;

// The date the server refused as past its today, with that today: unlike a
// failed load, asking again cannot help.
let refusal = null;

// The date whose latest request failed or was refused and was reported, so a
// failed reload does not ask for it again; Save retries it.
let reportedDate = null;

// Names the form currently open; a save started on another must not act on it.
let formToken = 0;

// The form whose save is under way; a refresh then waits for that save.
let savingToken = null;

// Whether that form's prefill predates another form's save that landed meanwhile.
let staleAfterSave = false;

// The form a reload under way has set aside; a reload started meanwhile finds
// only its spinner, so it takes this over.
let pendingReload = null;

// Whether the rows are a spinner awaiting the prefill: Save has nothing to read.
let prefillLoading = false;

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
    addPosition: overlay.querySelector('[data-action="add-position"]'),
  };
}

/** Signed amount without a currency suffix; the delta column is native. */
function signedNative(value) {
  return `${value < 0 ? "-" : "+"}${formatAmount(Math.abs(value))}`;
}

function currencySymbol(currency) {
  return CURRENCY_SYMBOLS.get(currency) ?? currency;
}

function prefillUrl(isoDate) {
  const base = "/api/portfolio/snapshot/new";
  return isoDate ? `${base}?date=${encodeURIComponent(isoDate)}` : base;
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

/**
 * Whether the rows still hold readings for a date other than the chosen one. A
 * cleared date has none to wait for, so the rows keep showing what they hold.
 */
function readingsPending() {
  const { date } = snapshotElements();
  return Boolean(date.value) && readingsDate !== date.value;
}

/**
 * Recompute one row against the chosen date. The placeholders are what a blank
 * field records; the delta, `value − previous − deposit`, matches the backend's
 * `week_delta`, so a deposit never reads as a gain.
 */
function updateRow(row) {
  const { position, valueInput, depositInput, delta, stale } = rowElements(row);
  if (!position) return;

  delta.classList.remove("is-gain", "is-loss", "is-carried");
  if (readingsPending()) {
    valueInput.placeholder = "";
    depositInput.placeholder = "";
    stale.hidden = true;
    delta.textContent = "…";
    return;
  }

  const { stored, previous } = position;
  const kept = keptReading(position);
  valueInput.placeholder = kept ? formatAmount(kept.value) : "";
  // A blank deposit on a recorded week keeps the stored one, as on the server.
  depositInput.placeholder = stored ? formatAmount(stored.deposit) : "0.00";
  stale.hidden = !previous?.carried;

  const value = parseAmountInput(valueInput.value);
  const deposit = parseAmountInput(depositInput.value);
  valueInput.classList.toggle("is-invalid", Number.isNaN(value));
  depositInput.classList.toggle("is-invalid", Number.isNaN(deposit));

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
  if (readingsPending()) {
    total.textContent = "—";
    return;
  }
  let sum = 0;

  for (const row of rows.querySelectorAll(".snapshot-row")) {
    const { position, valueInput } = rowElements(row);
    if (!position) continue;
    const kept = keptReading(position);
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
  // Until the chosen date's readings are in, `replaces` speaks for another date.
  const warns = Boolean(date.value) && replaces && !readingsPending();

  hint.classList.toggle("is-warning", warns);
  hint.textContent = hintText(date.value, warns);
  // A busy button shows a spinner; saveSnapshot relabels it once done.
  if (!save.disabled)
    save.textContent = warns ? "Replace snapshot" : "Save snapshot";
}

function refusalMessage() {
  return `Pick a date up to ${formatDateDots(refusal.today)}`;
}

function hintText(isoDate, warns) {
  if (!isoDate) return "Pick a date.";
  const day = formatDateDots(isoDate);
  if (warns)
    return `A snapshot for ${day} already exists — saving replaces it.`;
  if (!readingsPending()) return baseHint();
  if (requestedDate === isoDate) return `Loading the week of ${day}…`;
  if (refusal?.date === isoDate) return `${refusalMessage()}.`;
  return `Couldn't load the week of ${day} — saving tries again.`;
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
  // A date picked during the reload whose readings have not answered yet.
  const inFlight = requestedDate !== readingsDate ? requestedDate : null;

  positions.clear();
  replaces = payload.replaces;
  lastSnapshotDate = payload.last_snapshot_date;
  requestedDate = payload.date;
  readingsDate = payload.date;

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
  // The live field, not the set-aside date: a pick made under the spinner wins,
  // on the first load too. A clear made during a reload is undone, here and in
  // `restoreForm` alike.
  const wanted = date.value || entries?.date || null;
  const keepsDate = Boolean(wanted) && wanted <= today;
  date.value = keepsDate ? wanted : minIso(payload.suggested_date, today);
  if (entries) restoreFields(entries.fields);

  // The browser's day may lag the server's across midnight, moving the date
  // off the one the readings were sent for. A request already out for another
  // date is kept: `applyReadings` finds positions at answer time, so it fits
  // the rebuilt rows. One for the payload's own date is redundant, so it must
  // neither answer nor report, and Save must not wait for it.
  if (date.value === payload.date) {
    readingsRequest += 1;
    pendingReadings = Promise.resolve();
  } else if (date.value === inFlight) requestedDate = inFlight;
  else requestReadings(date.value);
  syncRows();
  return positions.size;
}

/** Take over readings for another date, leaving the rows and typed text alone. */
function applyReadings(payload) {
  replaces = payload.replaces;
  readingsDate = payload.date;
  payload.depots.forEach((depot) => {
    depot.positions.forEach(({ id, stored, previous }) => {
      const known = positions.get(id);
      if (known) positions.set(id, { ...known, stored, previous });
    });
  });
}

async function fetchReadings(isoDate) {
  // A reopened form may ask for the same date, so the date alone cannot tell.
  const token = formToken;
  readingsRequest += 1;
  const request = readingsRequest;
  const isCurrent = () =>
    token === formToken &&
    request === readingsRequest &&
    isoDate === requestedDate;
  try {
    const response = await apiFetch(prefillUrl(isoDate));
    if (!response.ok) throw new Error(`Readings failed: ${response.status}`);
    const payload = await response.json();
    // A later request, date change or a closed form has made this answer stale.
    if (!isCurrent()) return;
    // Past its today the server answers with the suggestion instead.
    if (payload.date !== isoDate) {
      requestedDate = null;
      refusal = { date: isoDate, today: payload.today };
      reportedDate = isoDate;
      syncDateHint();
      showErrorToast(refusalMessage());
      return;
    }
    applyReadings(payload);
    syncRows();
  } catch (error) {
    // Nobody is waiting for a superseded request, a date no longer chosen or a
    // closed form.
    if (!isCurrent()) return;
    console.error("Error loading snapshot readings:", error);
    // Forget the request, so picking the date again retries it.
    requestedDate = null;
    reportedDate = isoDate;
    syncDateHint();
    showErrorToast("Failed to load the chosen week");
  }
}

function requestReadings(isoDate) {
  requestedDate = isoDate;
  reportedDate = null;
  pendingReadings = fetchReadings(isoDate);
}

/**
 * Wait for the chosen date's readings; false when they could not be had, which
 * `fetchReadings` has already reported, or when the form was closed meanwhile.
 */
async function awaitChosenReadings(token) {
  const { date } = snapshotElements();
  let retried = false;
  for (;;) {
    await pendingReadings;
    if (token !== formToken) return false;
    // Cleared while waiting: there is no date to ask the server about.
    if (!date.value) {
      showErrorToast("Pick a date");
      date.focus();
      return false;
    }
    if (readingsDate === date.value) return true;
    // The date moved while waiting; its own request is already on the way.
    if (requestedDate === date.value) continue;
    if (refusal?.date === date.value) {
      showErrorToast(refusalMessage());
      return false;
    }
    // Failed and reported: ask once more per save.
    if (retried) return false;
    retried = true;
    requestReadings(date.value);
  }
}

/** Fetch the readings for a newly chosen date; the rows follow once they arrive. */
function onDateChanged() {
  const { date } = snapshotElements();
  // Nothing to ask for, but the hint and label may still speak for the date
  // just left: cleared, or picked again after clearing.
  if (!date.value || date.value === requestedDate) {
    syncRows();
    return;
  }
  if (date.value === readingsDate) {
    // The rows already hold its readings; any answer still on its way is
    // stale, so Save must not wait for it.
    requestedDate = date.value;
    pendingReadings = Promise.resolve();
    syncRows();
    return;
  }
  requestReadings(date.value);
  syncRows();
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
  // Set aside before the spinner replaces the rows they live in.
  const reload = keepEntries ? (pendingReload ?? setAsideForm()) : null;
  rows.innerHTML =
    '<div class="snapshot-loading"><div class="spinner"></div></div>';
  prefillLoading = true;
  retireForm();
  pendingReload = reload;
  const token = formToken;

  try {
    const response = await apiFetch(prefillUrl(reload?.entries.date));
    if (!response.ok) throw new Error(`Prefill failed: ${response.status}`);
    const payload = await response.json();
    // A reload or a close since has made this answer stale.
    if (token !== formToken) return;
    pendingReload = null;
    endPrefillLoading();
    const count = applyPrefill(payload, reload?.entries ?? null);
    if (count === 0) {
      closeSnapshotModal();
      openPositionModal();
      return;
    }
    refocusField(reload?.focus);
  } catch (error) {
    if (token !== formToken) return;
    pendingReload = null;
    endPrefillLoading();
    console.error("Error loading snapshot prefill:", error);
    // Only the reload failed; the form it would have refreshed is still usable.
    if (reload) {
      restoreForm(reload);
      showErrorToast("Couldn't refresh the form — your entries are kept");
      return;
    }
    closeSnapshotModal();
    showErrorToast("Failed to load positions");
  }
}

/**
 * Take the rows out of the form, live inputs and all, together with what they
 * hold, so a failed reload can put them back as they were.
 */
function setAsideForm() {
  const { rows } = snapshotElements();
  const entries = captureEntries();
  const fragment = document.createDocumentFragment();
  const focus = focusedField();
  fragment.append(...rows.childNodes);
  return { entries, rows: fragment, readingsDate, focus };
}

/** Which row field has focus, by position and field, so a rebuilt row can take it back. */
function focusedField() {
  const { rows } = snapshotElements();
  const active = document.activeElement;
  if (!active || !rows.contains(active) || !active.dataset.field) return null;
  const row = active.closest(".snapshot-row");
  if (!row) return null;
  return { positionId: row.dataset.positionId, field: active.dataset.field };
}

/** Give focus back to a field set aside with its row, unless the user moved on. */
function refocusField(focus) {
  if (!focus) return;
  const active = document.activeElement;
  if (active && active !== document.body) return;
  const { rows } = snapshotElements();
  rows
    .querySelector(
      `[data-position-id="${focus.positionId}"] [data-field="${focus.field}"]`,
    )
    ?.focus();
}

/** Put set-aside rows back, with the readings they were showing. */
function restoreForm(reload) {
  const { date, rows } = snapshotElements();
  rows.replaceChildren(reload.rows);
  // As after a successful reload: a clear made meanwhile is undone.
  if (!date.value) date.value = reload.entries.date;
  // Readings applied or asked for during the reload belong to this form and
  // match `positions`, so they stay. Otherwise only readings already in return:
  // a request the reload dropped will never answer.
  if (readingsDate === null) readingsDate = reload.readingsDate;
  if (requestedDate === null) requestedDate = readingsDate;
  // The date may have moved back under a request for one picked and cleared
  // meanwhile: drop that request, or ask for the date if its readings are gone.
  // A request answered during the reload was reported then; asking again would
  // only repeat its toast, so the retry is left to Save.
  if (date.value === reportedDate) syncRows();
  else onDateChanged();
  refocusField(reload.focus);
}

/**
 * Make way for another form: readings and saves still on their way belong to
 * the one being replaced, so Save is released for its successor.
 */
function retireForm() {
  formToken += 1;
  requestedDate = null;
  readingsDate = null;
  refusal = null;
  reportedDate = null;
  staleAfterSave = false;
  pendingReload = null;
  releaseSave();
}

/**
 * End Save's busy state; `syncDateHint` relabels it once readings are in. Over
 * the prefill spinner both stay locked.
 */
function releaseSave() {
  const { save, addPosition } = snapshotElements();
  save.disabled = prefillLoading;
  save.textContent = "Save snapshot";
  addPosition.disabled = prefillLoading;
}

/** Unlock Save once rows are back, before they relabel it. */
function endPrefillLoading() {
  prefillLoading = false;
  releaseSave();
}

/** Open the dialog first, so focus and the spinner land inside it, then fill it. */
export function openSnapshotModal() {
  const elements = snapshotElements();
  if (!elements) return;
  showOverlay(elements.overlay);
  // A closed form's date must not pass for a pick made under the spinner.
  elements.date.value = "";
  loadPrefill();
}

/** Close the dialog and drop the rows, so a stale list cannot flash. */
export function closeSnapshotModal() {
  const elements = snapshotElements();
  if (!elements) return;
  hideOverlay(elements.overlay);
  elements.rows.innerHTML = "";
  positions.clear();
  prefillLoading = false;
  retireForm();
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
    if (value === null && !keptReading(position))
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
  const { date, save, addPosition } = snapshotElements();
  if (!date.value) {
    showErrorToast("Pick a date");
    date.focus();
    return;
  }

  const token = formToken;
  savingToken = token;
  // Busy before the first await, so a second click cannot post again.
  save.innerHTML = '<div class="spinner"></div>';
  save.disabled = true;
  // Its reload would retire the form, dropping this save without a word.
  addPosition.disabled = true;
  try {
    await postChosen(token);
  } finally {
    // A form opened since owns the button now; retireForm released it.
    if (token === formToken) {
      savingToken = null;
      releaseSave();
      if (staleAfterSave) refreshOpenForm();
      // Readings that landed meanwhile may have changed the label.
      else if (positions.size > 0) syncDateHint();
    }
  }
}

function formOpen() {
  return snapshotElements().overlay.classList.contains("active");
}

/**
 * Reload the open form after a save elsewhere landed. Reloading retires the
 * form, so while its own save is under way the reload waits for that save.
 */
function refreshOpenForm({ keepEntries = positions.size > 0 } = {}) {
  if (!formOpen()) return;
  if (savingToken === formToken) {
    staleAfterSave = true;
    return;
  }
  loadPrefill({ keepEntries });
}

/** Post the chosen date's rows once they are readable; quiet if `token` is retired. */
async function postChosen(token) {
  const { date } = snapshotElements();
  // Validate against the chosen date's readings, not the previous date's.
  if (!(await awaitChosenReadings(token))) return;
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
  await postSnapshot(date.value, collected.rows, token);
}

async function postSnapshot(isoDate, rows, token) {
  try {
    const response = await sendJson("/api/portfolio/snapshot", "POST", {
      date: isoDate,
      rows,
    });
    if (!response.ok) {
      // The dialog stays open; the message names the offending row.
      showErrorToast(await errorMessage(response, "Failed to save snapshot"));
      return;
    }
    // Saved either way, but a form opened since is not this one to close: its
    // prefill may predate this save, so it is reloaded instead.
    if (token === formToken) closeSnapshotModal();
    else refreshOpenForm();
    await loadPortfolio();
    showNoticeToast("Snapshot saved");
  } catch (error) {
    console.error("Error saving snapshot:", error);
    showErrorToast("Failed to save snapshot");
  }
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

  // Reloads the prefill so a new position appears in the open form, and the
  // view too: a form cancelled afterwards saves nothing that would reload it.
  overlay
    .querySelector('[data-action="add-position"]')
    .addEventListener("click", () =>
      openPositionModal({
        onSaved: () => {
          if (formOpen()) refreshOpenForm({ keepEntries: true });
          return loadPortfolio();
        },
      }),
    );

  rows.addEventListener("input", (event) => {
    const row = event.target.closest(".snapshot-row");
    if (!row) return;
    updateRow(row);
    updateTotal();
  });

  date.addEventListener("input", onDateChanged);
  date.addEventListener("change", onDateChanged);
}
