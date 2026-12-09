/**
 * The weekly snapshot form and the add-position dialog.
 *
 * The rules worth pinning down are the ones the server cannot express: a blank
 * field travels as `null` (carry forward) rather than a guessed zero, the delta
 * subtracts the deposit so money paid in never reads as a gain, and a date that
 * already has a snapshot says so before it replaces one.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeSnapshotModal,
  openSnapshotModal,
  setupSnapshotListeners,
} from "../../static/js/portfolio-snapshot.js";
import { setupPositionListeners } from "../../static/js/portfolio-position.js";
import { loadPortfolio } from "../../static/js/portfolio.js";
import { showErrorToast, showNoticeToast } from "../../static/js/toast.js";
import { todayIso } from "../../static/js/dom.js";
import { flushUi, jsonResponse } from "./helpers.js";

vi.mock("../../static/js/portfolio.js", () => ({
  loadPortfolio: vi.fn(async () => {}),
}));
vi.mock("../../static/js/toast.js", () => ({
  showErrorToast: vi.fn(),
  showNoticeToast: vi.fn(),
}));
vi.mock("../../static/js/modals.js", () => ({
  showOverlay: (overlay) => overlay.classList.add("active"),
  hideOverlay: (overlay) => overlay.classList.remove("active"),
}));

const markup = `
  <div class="portfolio-view">
    <button data-action="open-snapshot"></button>
    <div data-el="portfolio-empty">
      <button data-action="add-position"></button>
    </div>
  </div>
  <div class="modal-overlay" data-el="portfolio-snapshot-modal">
    <div class="modal modal-sheet snapshot-modal">
      <div class="modal-header">
        <p class="snapshot-hint" data-el="snapshot-hint"></p>
        <label><input type="date" data-el="snapshot-date" /></label>
        <button class="modal-close"></button>
      </div>
      <div class="modal-body">
        <div data-el="snapshot-rows"></div>
        <button data-action="add-position"></button>
      </div>
      <div class="modal-footer">
        <b data-el="snapshot-total"></b>
        <button data-action="cancel"></button>
        <button class="btn-primary" data-el="snapshot-save"
                data-action="save-snapshot">Save snapshot</button>
      </div>
    </div>
  </div>
  <div class="modal-overlay" data-el="portfolio-position-modal">
    <div class="modal modal-sm">
      <div class="modal-header"><button class="modal-close"></button></div>
      <div class="modal-body">
        <input data-el="position-name" />
        <select data-el="position-kind">
          <option value="etf">ETF</option>
          <option value="fund">Fund</option>
          <option value="stock">Stock</option>
        </select>
        <input data-el="position-currency" value="EUR" />
        <select data-el="position-depot"></select>
        <div class="is-hidden" data-el="position-depot-new">
          <input data-el="position-depot-name" />
        </div>
      </div>
      <div class="modal-footer">
        <button data-action="cancel"></button>
        <button data-el="position-save" data-action="save-position"></button>
      </div>
    </div>
  </div>
`;

/** One recorded week of a position, as the prefill sends it. */
function reading(date, value, overrides = {}) {
  return { date, value, deposit: 0, fx_rate: 1, carried: false, ...overrides };
}

/** Each position's recorded weeks, ascending, as the server stores them. */
function history() {
  return new Map([
    [
      10,
      [
        reading("2019-12-23", 900, { deposit: 900 }),
        reading("2019-12-30", 1000),
      ],
    ],
    [11, [reading("2019-12-30", 216, { fx_rate: 1.08 })]],
  ]);
}

/** The week recorded on `isoDate` and the newest one before it, as the server picks them. */
function readingsOn(weeks, isoDate) {
  const stored = weeks.find((week) => week.date === isoDate) ?? null;
  const previous = weeks.findLast((week) => week.date < isoDate) ?? null;
  return { stored, previous };
}

/**
 * The prefill the server answers for `isoDate`: two depots, one of them
 * holding the positions in `weeks`.
 */
function prefillOn(isoDate, weeks = history()) {
  const position = (id, name, currency) => ({
    id,
    name,
    kind: "etf",
    currency,
    ...readingsOn(weeks.get(id), isoDate),
  });
  const positions = [
    position(10, "MSCI World SRI", "EUR"),
    position(11, "FTSE All-World", "USD"),
  ];
  return {
    today: todayIso(),
    suggested_date: "2020-01-06",
    date: isoDate,
    replaces: positions.some((entry) => entry.stored !== null),
    last_snapshot_date: "2019-12-30",
    depots: [
      { id: 1, name: "Trade Republic", positions },
      { id: 2, name: "Deka", positions: [] },
    ],
  };
}

/** The prefill a fresh open receives: readings on the suggested date. */
function prefill(overrides = {}) {
  return { ...prefillOn("2020-01-06"), ...overrides };
}

const snapshotOverlay = () =>
  document.querySelector('[data-el="portfolio-snapshot-modal"]');
const positionOverlay = () =>
  document.querySelector('[data-el="portfolio-position-modal"]');
const dateInput = () => document.querySelector('[data-el="snapshot-date"]');
const hint = () => document.querySelector('[data-el="snapshot-hint"]');
const saveButton = () => document.querySelector('[data-el="snapshot-save"]');
// The formatters join amount and symbol with a non-breaking space (dom.js).
const EUR = " €";

const totalText = () =>
  document.querySelector('[data-el="snapshot-total"]').textContent;
const rowFor = (id) => document.querySelector(`[data-position-id="${id}"]`);
const fieldOf = (id, field) =>
  rowFor(id).querySelector(`[data-field="${field}"]`);
const deltaOf = (id) => rowFor(id).querySelector(".snapshot-cell-delta");
const staleOf = (id) =>
  rowFor(id).querySelector(".snapshot-cell-name .snapshot-row-stale");

/** Type into a field the way the delegated input listener sees it. */
function type(input, value) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Pick another date and let the readings request for it settle. */
async function chooseDate(isoDate, weeks = history()) {
  global.fetch.mockResolvedValueOnce(jsonResponse(prefillOn(isoDate, weeks)));
  type(dateInput(), isoDate);
  await flushUi();
}

/**
 * Open the form and let the prefill request settle, along with any readings
 * request it triggers, answered by `followUps` in order.
 */
async function openForm(payload = prefill(), ...followUps) {
  global.fetch.mockResolvedValueOnce(jsonResponse(payload));
  followUps.forEach((followUp) =>
    global.fetch.mockResolvedValueOnce(jsonResponse(followUp)),
  );
  openSnapshotModal();
  await flushUi();
}

const lastRequest = () => global.fetch.mock.calls.at(-1);
const lastBody = () => JSON.parse(lastRequest()[1].body);

describe("snapshot form", () => {
  beforeEach(() => {
    document.body.innerHTML = markup;
    global.fetch = vi.fn();
    vi.mocked(loadPortfolio).mockClear();
    vi.mocked(showErrorToast).mockClear();
    vi.mocked(showNoticeToast).mockClear();
    setupSnapshotListeners();
    setupPositionListeners();
  });

  it("renders one labelled group per depot that holds positions", async () => {
    await openForm();

    expect(global.fetch.mock.calls[0][0]).toBe("/api/portfolio/snapshot/new");
    const labels = [...document.querySelectorAll(".snapshot-depot")].map(
      (element) => element.textContent,
    );
    expect(labels).toEqual(["Trade Republic"]);
    expect(document.querySelectorAll(".snapshot-row")).toHaveLength(2);
  });

  it("prefills the suggested date", async () => {
    await openForm();

    expect(dateInput().value).toBe("2020-01-06");
    expect(dateInput().max).toBe(todayIso());
    expect(hint().textContent).toContain("Last snapshot 30.12.2019");
  });

  it("clamps a suggested date that lies after the cap", async () => {
    await openForm(
      prefill({ suggested_date: "2099-01-05", date: "2099-01-05" }),
      prefillOn(todayIso()),
    );

    expect(dateInput().value).toBe(todayIso());
    // The readings were sent for another date, so the form asks again.
    expect(lastRequest()[0]).toBe(
      `/api/portfolio/snapshot/new?date=${todayIso()}`,
    );
  });

  it("caps the date at the server's today when the browser is a day ahead", async () => {
    // Shortly after midnight in Berlin a UTC server is still on yesterday and
    // would reject today's date as lying in the future.
    await openForm(prefill({ today: "2019-12-31" }), prefillOn("2019-12-31"));

    expect(dateInput().value).toBe("2019-12-31");
    expect(dateInput().max).toBe("2019-12-31");
    expect(fieldOf(10, "value").placeholder).toBe("1,000.00");
  });

  it("shows an untouched row as carried", async () => {
    await openForm();

    expect(deltaOf(10).textContent).toBe("carried");
    expect(deltaOf(10).classList.contains("is-carried")).toBe(true);
  });

  it("marks a row whose previous reading was itself carried", async () => {
    // The two meanings of "carried" live in different cells: the delta speaks
    // about this save, the name cell about the number it compares against.
    const weeks = history();
    weeks.get(10)[1].carried = true;
    await openForm(prefillOn("2020-01-06", weeks));

    expect(staleOf(10).textContent.trim()).toBe("· last value carried");
    expect(staleOf(10).hidden).toBe(false);
    expect(staleOf(11).hidden).toBe(true);
  });

  it("keeps the carried-previous marker once a real value is typed", async () => {
    const weeks = history();
    weeks.get(10)[1].carried = true;
    await openForm(prefillOn("2020-01-06", weeks));

    type(fieldOf(10, "value"), "1.100");

    // The row is no longer carrying anything forward, but its delta still
    // measures against a copied reading, so the caveat stays.
    expect(staleOf(10).hidden).toBe(false);
    expect(deltaOf(10).textContent).toBe("+100.00");
    expect(deltaOf(10).classList.contains("is-carried")).toBe(false);
  });

  it("subtracts the deposit from the live delta", async () => {
    await openForm();

    type(fieldOf(10, "value"), "1.150");
    type(fieldOf(10, "deposit"), "100");

    // 1150 − 1000 − 100: the deposit is money moved in, not a gain.
    expect(deltaOf(10).textContent).toBe("+50.00");
    expect(deltaOf(10).classList.contains("is-gain")).toBe(true);
  });

  it("compares a backdated week against the reading before it", async () => {
    // The server carries a blank row from the newest week before the chosen
    // date, not from the newest week overall, so the form must do the same.
    await openForm();

    await chooseDate("2019-12-27");

    expect(fieldOf(10, "value").placeholder).toBe("900.00");
    expect(deltaOf(10).textContent).toBe("carried");
    // No reading of position 11 precedes the date, so it has nothing to carry.
    expect(fieldOf(11, "value").placeholder).toBe("");
    expect(deltaOf(11).textContent).toBe("—");
    expect(totalText()).toBe(`900.00${EUR}`);

    type(fieldOf(10, "value"), "950");
    expect(deltaOf(10).textContent).toBe("+50.00");
  });

  it("keeps a recorded week's value when its row stays blank", async () => {
    await openForm();

    await chooseDate("2019-12-30");

    expect(fieldOf(10, "value").placeholder).toBe("1,000.00");
    expect(deltaOf(10).textContent).toBe("unchanged");

    // A corrected value still measures against the week before it.
    type(fieldOf(10, "value"), "1.100");
    expect(deltaOf(10).textContent).toBe("+200.00");
  });

  it("shows a recorded week's deposit as what a blank deposit keeps", async () => {
    await openForm();

    await chooseDate("2019-12-23");
    expect(fieldOf(10, "deposit").placeholder).toBe("900.00");

    // A new week records no deposit unless one is typed.
    await chooseDate("2020-01-06");
    expect(fieldOf(10, "deposit").placeholder).toBe("0.00");
  });

  it("measures a deposit-only correction against the kept value", async () => {
    await openForm();
    await chooseDate("2019-12-23");

    // The stored 900 stays and now counts as a deposit of 800: a 100 gain.
    type(fieldOf(10, "deposit"), "800");

    expect(deltaOf(10).textContent).toBe("+100.00");
    expect(deltaOf(10).classList.contains("is-carried")).toBe(false);
  });

  it("refuses a blank row on a date before its first reading", async () => {
    await openForm();
    await chooseDate("2019-12-20");

    saveButton().click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith(
      "MSCI World SRI needs a value for its first snapshot",
    );
    // The prefill and the readings for the chosen date; nothing was posted.
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("marks an unparseable field and blanks its delta", async () => {
    await openForm();

    type(fieldOf(10, "value"), "12,3,4");

    expect(fieldOf(10, "value").classList.contains("is-invalid")).toBe(true);
    expect(deltaOf(10).textContent).toBe("—");
  });

  it("totals the carried and the typed values in EUR", async () => {
    await openForm();

    // 1000 EUR carried + 216 USD at 1.08 = 1200 EUR.
    expect(totalText()).toBe(`1,200.00${EUR}`);

    type(fieldOf(11, "value"), "324");
    expect(totalText()).toBe(`1,300.00${EUR}`);
  });

  it("posts blank fields as null and reloads the view", async () => {
    await openForm();
    type(fieldOf(10, "value"), "1.150");
    global.fetch.mockResolvedValueOnce(jsonResponse({ success: true }));

    saveButton().click();
    await flushUi();

    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody()).toEqual({
      date: "2020-01-06",
      rows: [
        { position_id: 10, value: 1150, deposit: null },
        { position_id: 11, value: null, deposit: null },
      ],
    });
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
    expect(loadPortfolio).toHaveBeenCalledTimes(1);
    expect(showNoticeToast).toHaveBeenCalledWith("Snapshot saved");
  });

  it("keeps the form open and reports the server's message on a refusal", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(
      jsonResponse(
        { success: false, error: "Position 10 was closed on 2019-12-30" },
        { ok: false, status: 400 },
      ),
    );

    saveButton().click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith(
      "Position 10 was closed on 2019-12-30",
    );
    expect(snapshotOverlay().classList.contains("active")).toBe(true);
    expect(loadPortfolio).not.toHaveBeenCalled();
  });

  it("announces that a known date is replaced rather than added", async () => {
    await openForm();

    await chooseDate("2019-12-30");

    expect(hint().textContent).toBe(
      "A snapshot for 30.12.2019 already exists — saving replaces it.",
    );
    expect(hint().classList.contains("is-warning")).toBe(true);
    expect(saveButton().textContent).toBe("Replace snapshot");

    await chooseDate("2020-01-06");
    expect(saveButton().textContent).toBe("Save snapshot");
    expect(hint().classList.contains("is-warning")).toBe(false);
  });

  it("warns about a recorded week older than the newest one", async () => {
    await openForm();

    await chooseDate("2019-12-23");

    expect(hint().textContent).toBe(
      "A snapshot for 23.12.2019 already exists — saving replaces it.",
    );
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("asks the server for the readings of a newly chosen date", async () => {
    await openForm();

    await chooseDate("2019-12-23");

    expect(lastRequest()[0]).toBe(
      "/api/portfolio/snapshot/new?date=2019-12-23",
    );
    // Typed text survives: only the readings behind the rows change.
    expect(document.querySelectorAll(".snapshot-row")).toHaveLength(2);
  });

  it("drops readings that arrive for a date no longer chosen", async () => {
    await openForm();
    let answerFirst;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerFirst = resolve;
      }),
    );

    type(dateInput(), "2019-12-30");
    type(dateInput(), "2020-01-06");
    await flushUi();
    answerFirst(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    // The rows still held 2020-01-06's readings, so nothing was asked again.
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(saveButton().textContent).toBe("Save snapshot");
    expect(deltaOf(10).textContent).toBe("carried");
  });

  it("shows the new date as loading until its readings arrive", async () => {
    await openForm();
    await chooseDate("2019-12-30");
    expect(saveButton().textContent).toBe("Replace snapshot");
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );

    type(dateInput(), "2020-01-06");

    expect(hint().textContent).toBe("Loading the week of 06.01.2020…");
    expect(hint().classList.contains("is-warning")).toBe(false);
    expect(saveButton().textContent).toBe("Save snapshot");
    expect(deltaOf(10).textContent).toBe("…");
    expect(fieldOf(10, "value").placeholder).toBe("");
    expect(totalText()).toBe("—");

    answerReadings(jsonResponse(prefillOn("2020-01-06")));
    await flushUi();

    expect(hint().textContent).toContain("Last snapshot 30.12.2019");
    expect(deltaOf(10).textContent).toBe("carried");
  });

  it("says so when the chosen date's readings failed", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(
      jsonResponse({}, { ok: false, status: 500 }),
    );

    type(dateInput(), "2019-12-30");
    await flushUi();

    expect(hint().textContent).toBe(
      "Couldn't load the week of 30.12.2019 — saving tries again.",
    );
    expect(saveButton().textContent).toBe("Save snapshot");
  });

  it("stays quiet when readings fail for a form already closed", async () => {
    await openForm();
    let failReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failReadings = reject;
      }),
    );

    type(dateInput(), "2019-12-30");
    closeSnapshotModal();
    failReadings(new Error("timeout"));
    await flushUi();

    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("saves only once the chosen date's readings are in", async () => {
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-20");

    saveButton().click();
    await flushUi();
    // Still the suggested date's readings: a blank row would look carried.
    expect(showErrorToast).not.toHaveBeenCalled();

    answerReadings(jsonResponse(prefillOn("2019-12-20")));
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith(
      "MSCI World SRI needs a value for its first snapshot",
    );
  });

  it("asks again when a date is picked again after its readings failed", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(
      jsonResponse({}, { ok: false, status: 500 }),
    );
    type(dateInput(), "2019-12-30");
    await flushUi();
    expect(showErrorToast).toHaveBeenCalledWith(
      "Failed to load the chosen week",
    );

    await chooseDate("2019-12-30");

    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("reuses the rows' readings when their date is picked again", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(
      jsonResponse({}, { ok: false, status: 500 }),
    );
    type(dateInput(), "2019-12-30");
    await flushUi();

    type(dateInput(), "2020-01-06");
    await flushUi();

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(showErrorToast).toHaveBeenCalledTimes(1);
    expect(hint().textContent).toContain("Last snapshot 30.12.2019");
    expect(deltaOf(10).textContent).toBe("carried");
  });

  it("fetches failed readings again before saving", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(
      jsonResponse({}, { ok: false, status: 500 }),
    );
    type(dateInput(), "2019-12-30");
    await flushUi();

    global.fetch
      .mockResolvedValueOnce(jsonResponse(prefillOn("2019-12-30")))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    saveButton().click();
    await flushUi();

    expect(global.fetch.mock.calls[2][0]).toBe(
      "/api/portfolio/snapshot/new?date=2019-12-30",
    );
    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody().date).toBe("2019-12-30");
  });

  it("posts nothing while the chosen date's readings keep failing", async () => {
    await openForm();
    global.fetch.mockResolvedValue(
      jsonResponse({}, { ok: false, status: 500 }),
    );
    type(dateInput(), "2019-12-30");
    await flushUi();

    saveButton().click();
    await flushUi();

    const posted = global.fetch.mock.calls.filter(
      ([url]) => url === "/api/portfolio/snapshot",
    );
    expect(posted).toHaveLength(0);
  });

  it("refuses a date the server answers with another week for", async () => {
    await openForm();
    global.fetch.mockResolvedValue(jsonResponse(prefillOn("2020-01-06")));
    type(dateInput(), "2099-01-05");
    await flushUi();

    const refusal = `Pick a date up to ${todayIso().split("-").reverse().join(".")}`;
    expect(showErrorToast).toHaveBeenCalledWith(refusal);
    // No retry can succeed, so the hint promises none.
    expect(hint().textContent).toBe(`${refusal}.`);
    saveButton().click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledTimes(2);
    // The prefill and the one refused readings request; nothing asked again.
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("saves against a date changed while the save was waiting", async () => {
    await openForm();
    let answerFirst;
    let answerSecond;
    global.fetch
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerSecond = resolve;
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true }));

    type(dateInput(), "2019-12-20");
    saveButton().click();
    type(dateInput(), "2019-12-30");
    answerFirst(jsonResponse(prefillOn("2019-12-20")));
    await flushUi();
    // The rows still hold 2020-01-06's readings, which must not be posted.
    expect(global.fetch).toHaveBeenCalledTimes(3);
    answerSecond(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    // Against 2019-12-20 both blank rows would lack a first value.
    expect(showErrorToast).not.toHaveBeenCalled();
    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody().date).toBe("2019-12-30");
  });

  it("saves against a date changed twice while the save was waiting", async () => {
    await openForm();
    const answers = [];
    const deferred = () =>
      new Promise((resolve) => {
        answers.push(resolve);
      });
    global.fetch
      .mockReturnValueOnce(deferred())
      .mockReturnValueOnce(deferred())
      .mockReturnValueOnce(deferred())
      .mockResolvedValueOnce(jsonResponse({ success: true }));

    type(dateInput(), "2019-12-20");
    saveButton().click();
    type(dateInput(), "2019-12-23");
    answers[0](jsonResponse(prefillOn("2019-12-20")));
    await flushUi();
    type(dateInput(), "2019-12-30");
    // Stale by now: the save must keep waiting instead of giving up quietly.
    answers[1](jsonResponse(prefillOn("2019-12-23")));
    await flushUi();
    answers[2](jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(showErrorToast).not.toHaveBeenCalled();
    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody().date).toBe("2019-12-30");
  });

  it("saves without waiting for a request for a date left behind", async () => {
    await openForm();
    // Never answers, like a request stuck until a network timeout.
    global.fetch
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    type(dateInput(), "2019-12-30");
    type(dateInput(), "2020-01-06");

    saveButton().click();
    await flushUi();

    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody().date).toBe("2020-01-06");
    expect(showNoticeToast).toHaveBeenCalledWith("Snapshot saved");
  });

  it("asks for a date when it is cleared while Save waits", async () => {
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");

    saveButton().click();
    type(dateInput(), "");
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(showErrorToast).toHaveBeenCalledTimes(1);
    expect(showErrorToast).toHaveBeenCalledWith("Pick a date");
    expect(hint().textContent).toBe("Pick a date.");
  });

  it("asks for a date as soon as it is cleared", async () => {
    await openForm();
    await chooseDate("2019-12-30");
    expect(saveButton().textContent).toBe("Replace snapshot");

    type(dateInput(), "");
    expect(hint().textContent).toBe("Pick a date.");
    expect(hint().classList.contains("is-warning")).toBe(false);
    expect(saveButton().textContent).toBe("Save snapshot");

    // Picked again, the rows' own readings speak once more.
    type(dateInput(), "2019-12-30");
    expect(hint().classList.contains("is-warning")).toBe(true);
    expect(saveButton().textContent).toBe("Replace snapshot");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("shows no loading state for a cleared date", async () => {
    await openForm();
    await chooseDate("2019-12-30");

    type(dateInput(), "");

    // Nothing is being fetched, so the rows keep what they show.
    expect(fieldOf(10, "value").placeholder).toBe("1,000.00");
    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(totalText()).not.toBe("—");
  });

  it("shows no loading state when readings land after the date was cleared", async () => {
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");
    type(dateInput(), "");
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(hint().textContent).toBe("Pick a date.");
    expect(hint().classList.contains("is-warning")).toBe(false);
    expect(saveButton().textContent).toBe("Save snapshot");
  });

  it("posts once for a double click while readings are loading", async () => {
    await openForm();
    let answerReadings;
    global.fetch
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerReadings = resolve;
        }),
      )
      .mockResolvedValue(jsonResponse({ success: true }));
    type(dateInput(), "2019-12-30");

    saveButton().click();
    saveButton().click();
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    const posted = global.fetch.mock.calls.filter(
      ([url]) => url === "/api/portfolio/snapshot",
    );
    expect(posted).toHaveLength(1);
    expect(showNoticeToast).toHaveBeenCalledTimes(1);
  });

  it("drops readings answers meant for a closed form", async () => {
    await openForm();
    await chooseDate("2019-12-30");
    let failReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        failReadings = resolve;
      }),
    );
    type(dateInput(), "2020-01-06");

    closeSnapshotModal();
    await openForm();
    failReadings(jsonResponse({}, { ok: false, status: 500 }));
    await flushUi();

    expect(showErrorToast).not.toHaveBeenCalled();
    expect(hint().textContent).toContain("Last snapshot 30.12.2019");
    expect(deltaOf(10).textContent).toBe("carried");
  });

  it("abandons a save whose form was closed while it waited", async () => {
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");

    saveButton().click();
    closeSnapshotModal();
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    // No second readings request for a form nobody is looking at.
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(showErrorToast).not.toHaveBeenCalled();
    expect(showNoticeToast).not.toHaveBeenCalled();
  });

  it("never saves a reopened form for a save started on the closed one", async () => {
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");

    saveButton().click();
    closeSnapshotModal();
    await openForm();
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    const posted = global.fetch.mock.calls.filter(
      ([url]) => url === "/api/portfolio/snapshot",
    );
    expect(posted).toHaveLength(0);
    expect(snapshotOverlay().classList.contains("active")).toBe(true);
    expect(showNoticeToast).not.toHaveBeenCalled();
  });

  it("releases Save for a reopened form while the closed one's save waits", async () => {
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");

    saveButton().click();
    closeSnapshotModal();
    await openForm();

    expect(saveButton().disabled).toBe(false);
    expect(saveButton().textContent).toBe("Save snapshot");

    // The reopened form's own save is busy when the abandoned one settles.
    let answerPost;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPost = resolve;
      }),
    );
    saveButton().click();
    await flushUi();
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(saveButton().disabled).toBe(true);
    answerPost(jsonResponse({ success: true }));
    await flushUi();
    expect(showNoticeToast).toHaveBeenCalledTimes(1);
  });

  it("reloads a reopened form once the closed one's save has landed", async () => {
    await openForm();
    let answerPost;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPost = resolve;
      }),
    );
    saveButton().click();
    await flushUi();
    closeSnapshotModal();
    // The new prefill answers before the POST commits.
    await openForm(prefill({ replaces: false }));
    expect(saveButton().textContent).toBe("Save snapshot");

    global.fetch.mockResolvedValueOnce(
      jsonResponse(prefill({ replaces: true })),
    );
    answerPost(jsonResponse({ success: true }));
    await flushUi();

    expect(lastRequest()[0]).toBe(
      "/api/portfolio/snapshot/new?date=2020-01-06",
    );
    expect(snapshotOverlay().classList.contains("active")).toBe(true);
    expect(saveButton().textContent).toBe("Replace snapshot");
    expect(showNoticeToast).toHaveBeenCalledWith("Snapshot saved");
  });

  /** Save the open form with its POST held back; resolves to the POST's answer hook. */
  async function saveHeld() {
    let answerPost;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPost = resolve;
      }),
    );
    saveButton().click();
    await flushUi();
    return answerPost;
  }

  it("keeps a reopened form's waiting save when the closed one's save lands", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();

    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");
    saveButton().click();
    await flushUi();

    answerOldPost(jsonResponse({ success: true }));
    await flushUi();
    global.fetch.mockResolvedValueOnce(jsonResponse({ success: true }));
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody().date).toBe("2019-12-30");
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
  });

  it("lets a reopened form's posting save finish when the closed one's save lands", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerNewPost = await saveHeld();

    answerOldPost(jsonResponse({ success: true }));
    await flushUi();
    // No reload may retire the form while its own POST is out.
    expect(global.fetch).toHaveBeenCalledTimes(4);
    expect(saveButton().disabled).toBe(true);

    answerNewPost(jsonResponse({ success: true }));
    await flushUi();
    expect(global.fetch).toHaveBeenCalledTimes(4);
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
  });

  it("reloads a reopened form once its refused save has settled", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm(prefill({ replaces: false }));
    type(fieldOf(10, "value"), "1.200");
    const answerNewPost = await saveHeld();

    answerOldPost(jsonResponse({ success: true }));
    await flushUi();
    global.fetch.mockResolvedValueOnce(
      jsonResponse(prefill({ replaces: true })),
    );
    answerNewPost(
      jsonResponse({ error: "Refused" }, { ok: false, status: 400 }),
    );
    await flushUi();

    expect(lastRequest()[0]).toBe(
      "/api/portfolio/snapshot/new?date=2020-01-06",
    );
    expect(snapshotOverlay().classList.contains("active")).toBe(true);
    expect(fieldOf(10, "value").value).toBe("1.200");
    expect(saveButton().disabled).toBe(false);
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("keeps a reopened form when its refresh after the closed one's save fails", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    type(fieldOf(10, "value"), "1.200");

    global.fetch.mockRejectedValueOnce(new Error("offline"));
    answerOldPost(jsonResponse({ success: true }));
    await flushUi();

    expect(snapshotOverlay().classList.contains("active")).toBe(true);
    expect(fieldOf(10, "value").value).toBe("1.200");
    expect(deltaOf(10).textContent).toBe("+200.00");
    expect(showErrorToast).toHaveBeenCalledWith(
      "Couldn't refresh the form — your entries are kept",
    );

    global.fetch.mockResolvedValueOnce(jsonResponse({ success: true }));
    saveButton().click();
    await flushUi();
    expect(lastRequest()[0]).toBe("/api/portfolio/snapshot");
    expect(lastBody().rows[0].value).toBe(1200);
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
  });

  it("keeps typed entries when a second reload starts during the first", async () => {
    await openForm();
    const answerFirstPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerSecondPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    type(fieldOf(10, "value"), "1.200");

    let answerFirstReload;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerFirstReload = resolve;
      }),
    );
    answerFirstPost(jsonResponse({ success: true }));
    await flushUi();
    global.fetch.mockResolvedValueOnce(jsonResponse(prefill()));
    answerSecondPost(jsonResponse({ success: true }));
    await flushUi();
    answerFirstReload(jsonResponse(prefill()));
    await flushUi();

    expect(fieldOf(10, "value").value).toBe("1.200");
    expect(deltaOf(10).textContent).toBe("+200.00");
  });

  it("keeps focus in the field being typed into when the form reloads", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    fieldOf(10, "value").focus();
    type(fieldOf(10, "value"), "1.2");

    global.fetch.mockResolvedValueOnce(jsonResponse(prefill()));
    answerOldPost(jsonResponse({ success: true }));
    await flushUi();

    expect(document.activeElement).toBe(fieldOf(10, "value"));
    expect(fieldOf(10, "value").value).toBe("1.2");
  });

  it("keeps focus in the field being typed into when the reload fails", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    fieldOf(11, "deposit").focus();

    global.fetch.mockRejectedValueOnce(new Error("offline"));
    answerOldPost(jsonResponse({ success: true }));
    await flushUi();

    expect(document.activeElement).toBe(fieldOf(11, "deposit"));
  });

  /** Land a closed form's save on the reopened one, its reload held back. */
  async function reloadHeld(answerOldPost) {
    let answerReload;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReload = resolve;
      }),
    );
    answerOldPost(jsonResponse({ success: true }));
    await flushUi();
    return answerReload;
  }

  it("keeps a date picked while the form reloads", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    await chooseDate("2019-12-30");
    global.fetch.mockResolvedValueOnce(jsonResponse(prefillOn("2019-12-30")));
    answerReload(jsonResponse(prefill()));
    await flushUi();

    expect(dateInput().value).toBe("2019-12-30");
    expect(fieldOf(10, "value").placeholder).toBe("1,000.00");
    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("keeps the form's date when it is cleared while the form reloads", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    await chooseDate("2019-12-30");
    type(fieldOf(10, "value"), "1.200");
    const answerReload = await reloadHeld(answerOldPost);

    type(dateInput(), "");
    answerReload(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(dateInput().value).toBe("2019-12-30");
    expect(fieldOf(10, "value").value).toBe("1.200");
    expect(deltaOf(10).textContent).toBe("+300.00");
  });

  it("keeps the form's date when it is cleared while a failed reload ran", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    await chooseDate("2019-12-30");
    type(fieldOf(10, "value"), "1.200");
    const answerReload = await reloadHeld(answerOldPost);

    type(dateInput(), "");
    answerReload(Promise.reject(new Error("offline")));
    await flushUi();

    expect(dateInput().value).toBe("2019-12-30");
    expect(fieldOf(10, "value").value).toBe("1.200");
    expect(deltaOf(10).textContent).toBe("+300.00");
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  /** Pick a date while its readings request stays out; returns its settlers. */
  function chooseDateHeld(isoDate) {
    const settle = {};
    global.fetch.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        settle.resolve = resolve;
        settle.reject = reject;
      }),
    );
    type(dateInput(), isoDate);
    return settle;
  }

  it("drops the request for a date picked and cleared while a failed reload ran", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    await chooseDate("2019-12-23");
    const answerReload = await reloadHeld(answerOldPost);

    const picked = chooseDateHeld("2019-12-30");
    await flushUi();
    type(dateInput(), "");
    answerReload(Promise.reject(new Error("offline")));
    await flushUi();
    picked.resolve(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(dateInput().value).toBe("2019-12-23");
    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(hint().textContent).not.toContain("Couldn't load");
    expect(saveButton().textContent).toBe("Replace snapshot");
    expect(showErrorToast).not.toHaveBeenCalledWith(
      "Failed to load the chosen week",
    );
  });

  it("sends no second request for a date picked while the form reloads", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    const first = chooseDateHeld("2019-12-30");
    await flushUi();
    answerReload(jsonResponse(prefill()));
    await flushUi();
    const requests = global.fetch.mock.calls.length;

    first.resolve(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(global.fetch).toHaveBeenCalledTimes(requests);
    expect(showErrorToast).not.toHaveBeenCalled();
    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("drops a request for the reloaded date once the reload brings it", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    await chooseDate("2019-12-23");
    const answerReload = await reloadHeld(answerOldPost);

    chooseDateHeld("2019-12-30");
    await flushUi();
    const back = chooseDateHeld("2019-12-23");
    await flushUi();
    answerReload(jsonResponse(prefillOn("2019-12-23")));
    await flushUi();
    back.reject(new Error("offline"));
    await flushUi();

    expect(showErrorToast).not.toHaveBeenCalled();
    expect(dateInput().value).toBe("2019-12-23");
    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("reports a failed request for a date picked while the form reloads", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    const first = chooseDateHeld("2019-12-30");
    await flushUi();
    answerReload(jsonResponse(prefill()));
    await flushUi();

    first.reject(new Error("offline"));
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledTimes(1);
    expect(showErrorToast).toHaveBeenCalledWith(
      "Failed to load the chosen week",
    );
  });

  it("asks again for the form's date when a failed reload dropped its request", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const dropped = chooseDateHeld("2019-12-30");
    await flushUi();
    const answerReload = await reloadHeld(answerOldPost);

    let answerRetry;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerRetry = resolve;
      }),
    );
    answerReload(Promise.reject(new Error("offline")));
    await flushUi();

    expect(hint().textContent).toBe("Loading the week of 30.12.2019…");
    expect(lastRequest()[0]).toBe(
      "/api/portfolio/snapshot/new?date=2019-12-30",
    );

    answerRetry(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();
    dropped.resolve(jsonResponse(prefillOn("2020-01-06")));
    await flushUi();

    expect(deltaOf(10).textContent).toBe("unchanged");
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("reports a pick's failed request once when the reload fails too", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    const picked = chooseDateHeld("2019-12-30");
    await flushUi();
    picked.reject(new Error("offline"));
    await flushUi();
    const requests = global.fetch.mock.calls.length;
    answerReload(Promise.reject(new Error("offline")));
    await flushUi();

    expect(global.fetch).toHaveBeenCalledTimes(requests);
    expect(showErrorToast).toHaveBeenCalledTimes(2);
    expect(showErrorToast).toHaveBeenCalledWith(
      "Failed to load the chosen week",
    );
    expect(hint().textContent).toBe(
      "Couldn't load the week of 30.12.2019 — saving tries again.",
    );
  });

  it("reports a refused pick once when the reload fails too", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    const picked = chooseDateHeld("2099-01-05");
    await flushUi();
    picked.resolve(jsonResponse(prefillOn("2020-01-06")));
    await flushUi();
    const requests = global.fetch.mock.calls.length;
    answerReload(Promise.reject(new Error("offline")));
    await flushUi();

    const refusal = `Pick a date up to ${todayIso().split("-").reverse().join(".")}`;
    expect(global.fetch).toHaveBeenCalledTimes(requests);
    expect(showErrorToast).toHaveBeenCalledTimes(2);
    expect(showErrorToast).toHaveBeenCalledWith(refusal);
    expect(hint().textContent).toBe(`${refusal}.`);
  });

  it("keeps the readings of a date picked while a failed reload ran", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    await chooseDate("2019-12-30");
    answerReload(Promise.reject(new Error("offline")));
    await flushUi();

    expect(dateInput().value).toBe("2019-12-30");
    expect(deltaOf(10).textContent).toBe("unchanged");

    // The rows hold 2019-12-30's readings now, so the old date asks again.
    await chooseDate("2020-01-06");
    expect(deltaOf(10).textContent).toBe("carried");
    expect(saveButton().textContent).toBe("Save snapshot");
  });

  it("keeps a date picked while the form first loads", async () => {
    let answerPrefill;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPrefill = resolve;
      }),
    );
    openSnapshotModal();
    await flushUi();
    const picked = chooseDateHeld("2019-12-27");
    await flushUi();

    answerPrefill(jsonResponse(prefill()));
    await flushUi();
    picked.resolve(jsonResponse(prefillOn("2019-12-27")));
    await flushUi();

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(dateInput().value).toBe("2019-12-27");
    expect(fieldOf(10, "value").placeholder).toBe("900.00");
    expect(deltaOf(10).textContent).toBe("carried");
  });

  it("locks Save and adding a position while the form reloads", async () => {
    const addPosition = () =>
      snapshotOverlay().querySelector('[data-action="add-position"]');
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm();
    const answerReload = await reloadHeld(answerOldPost);

    expect(saveButton().disabled).toBe(true);
    expect(addPosition().disabled).toBe(true);
    const requests = global.fetch.mock.calls.length;
    saveButton().click();
    await flushUi();
    expect(global.fetch).toHaveBeenCalledTimes(requests);

    answerReload(jsonResponse(prefill({ replaces: true })));
    await flushUi();
    expect(saveButton().disabled).toBe(false);
    expect(addPosition().disabled).toBe(false);
    expect(saveButton().textContent).toBe("Replace snapshot");
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("unlocks Save once a failed reload has put the rows back", async () => {
    await openForm();
    const answerOldPost = await saveHeld();
    closeSnapshotModal();
    await openForm(prefill({ replaces: true }));
    const answerReload = await reloadHeld(answerOldPost);

    answerReload(Promise.reject(new Error("offline")));
    await flushUi();

    expect(saveButton().disabled).toBe(false);
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("locks adding a position while Save is busy", async () => {
    const addPosition = () =>
      snapshotOverlay().querySelector('[data-action="add-position"]');
    await openForm();
    let answerReadings;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerReadings = resolve;
      }),
    );
    type(dateInput(), "2019-12-30");
    saveButton().click();
    await flushUi();

    expect(addPosition().disabled).toBe(true);

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ error: "Refused" }, { ok: false, status: 400 }),
    );
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();
    expect(addPosition().disabled).toBe(false);
  });

  it("labels Save for the readings that arrived while it was busy", async () => {
    await openForm();
    let answerReadings;
    global.fetch
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerReadings = resolve;
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: "Refused" }, { ok: false, status: 400 }),
      );
    type(dateInput(), "2019-12-30");

    saveButton().click();
    answerReadings(jsonResponse(prefillOn("2019-12-30")));
    await flushUi();

    expect(saveButton().disabled).toBe(false);
    expect(saveButton().textContent).toBe("Replace snapshot");
  });

  it("refuses a first snapshot with no value to carry forward", async () => {
    await openForm(
      prefill({
        last_snapshot_date: null,
        depots: [
          {
            id: 1,
            name: "Trade Republic",
            positions: [
              {
                id: 12,
                name: "Take-Two",
                kind: "stock",
                currency: "USD",
                stored: null,
                previous: null,
              },
            ],
          },
        ],
      }),
    );

    expect(deltaOf(12).textContent).toBe("—");
    saveButton().click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith(
      "Take-Two needs a value for its first snapshot",
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("hands over to the position dialog when nothing is held yet", async () => {
    await openForm(prefill({ depots: [] }));

    expect(snapshotOverlay().classList.contains("active")).toBe(false);
    expect(positionOverlay().classList.contains("active")).toBe(true);
  });
});

describe("add position", () => {
  beforeEach(() => {
    document.body.innerHTML = markup;
    global.fetch = vi.fn();
    vi.mocked(loadPortfolio).mockClear();
    vi.mocked(showErrorToast).mockClear();
    setupSnapshotListeners();
    setupPositionListeners();
  });

  /** Open from the empty state and let the depot list settle. */
  async function openPositionForm(payload = prefill(), init = undefined) {
    global.fetch.mockResolvedValueOnce(jsonResponse(payload, init));
    document
      .querySelector('[data-el="portfolio-empty"] [data-action="add-position"]')
      .click();
    await flushUi();
  }

  const depotSelect = () =>
    document.querySelector('[data-el="position-depot"]');

  it("offers every depot plus a way to create one", async () => {
    await openPositionForm();

    const options = [...depotSelect().options].map((option) => [
      option.value,
      option.textContent,
    ]);
    expect(options).toEqual([
      ["1", "Trade Republic"],
      ["2", "Deka"],
      ["new", "New depot…"],
    ]);
    expect(depotSelect().value).toBe("1");
  });

  it("posts the position and reloads the view", async () => {
    await openPositionForm();
    document.querySelector('[data-el="position-name"]').value = "  Nvidia  ";
    document.querySelector('[data-el="position-kind"]').value = "stock";
    document.querySelector('[data-el="position-currency"]').value = "usd";
    global.fetch.mockResolvedValueOnce(jsonResponse({ success: true, id: 20 }));

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(lastRequest()[0]).toBe("/api/portfolio/positions");
    expect(lastBody()).toEqual({
      depot_id: 1,
      name: "Nvidia",
      kind: "stock",
      currency: "USD",
    });
    expect(positionOverlay().classList.contains("active")).toBe(false);
    expect(loadPortfolio).toHaveBeenCalledTimes(1);
  });

  it("creates the depot first when there is none to pick", async () => {
    // The state a fresh install starts in: no depots, so the select opens on
    // its "New depot…" entry and the name field is revealed.
    await openPositionForm(prefill({ depots: [] }));

    expect(depotSelect().value).toBe("new");
    expect(
      document
        .querySelector('[data-el="position-depot-new"]')
        .classList.contains("is-hidden"),
    ).toBe(false);

    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 7 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const [depotCall, positionCall] = global.fetch.mock.calls.slice(-2);
    expect(depotCall[0]).toBe("/api/portfolio/depots");
    expect(JSON.parse(depotCall[1].body)).toEqual({ name: "Trade Republic" });
    expect(positionCall[0]).toBe("/api/portfolio/positions");
    expect(JSON.parse(positionCall[1].body).depot_id).toBe(7);
  });

  it("finds a created depot by name when its response has no readable body", async () => {
    await openPositionForm(prefill({ depots: [] }));
    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => {
          throw new SyntaxError("bad json");
        },
      })
      .mockResolvedValueOnce(
        jsonResponse(
          prefill({
            depots: [{ id: 7, name: "Trade Republic", positions: [] }],
          }),
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(showErrorToast).not.toHaveBeenCalled();
    expect(lastRequest()[0]).toBe("/api/portfolio/positions");
    expect(lastBody().depot_id).toBe(7);
  });

  it("looks a created depot up on retry when neither its body nor the reload could be read", async () => {
    // A second post would hit the duplicate-name conflict: the depot exists.
    await openPositionForm(prefill({ depots: [] }));
    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => {
          throw new SyntaxError("bad json");
        },
      })
      .mockResolvedValueOnce(
        jsonResponse(
          { success: false, error: "Server error" },
          { ok: false, status: 500 },
        ),
      );

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith("Failed to add position");

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(
        jsonResponse(
          prefill({
            depots: [{ id: 7, name: "Trade Republic", positions: [] }],
          }),
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/positions",
    ]);
    expect(lastBody().depot_id).toBe(7);
  });

  // Leaves "Trade Republic" created on the server but its id unknown.
  async function failFirstDepotAttempt() {
    await openPositionForm(prefill({ depots: [] }));
    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => {
          throw new SyntaxError("bad json");
        },
      })
      .mockResolvedValueOnce(
        jsonResponse(
          { success: false, error: "Server error" },
          { ok: false, status: 500 },
        ),
      );
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
  }

  const createdDepotPrefill = () =>
    jsonResponse(
      prefill({ depots: [{ id: 7, name: "Trade Republic", positions: [] }] }),
    );

  it("renames the created depot when its name changes before a retry", async () => {
    // Posting "TR" instead would leave "Trade Republic" behind empty.
    await failFirstDepotAttempt();
    document.querySelector('[data-el="position-depot-name"]').value = "TR";

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(createdDepotPrefill())
      .mockResolvedValueOnce(jsonResponse({ success: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/depots/7",
      "/api/portfolio/positions",
    ]);
    const [, renameInit] = retryCalls[1];
    expect(renameInit.method).toBe("PATCH");
    expect(JSON.parse(renameInit.body)).toEqual({ name: "TR" });
    expect(lastBody().depot_id).toBe(7);
  });

  // The rename to "TR" never answers; whether the server applied it is unknown.
  async function loseRenameResponse() {
    await failFirstDepotAttempt();
    document.querySelector('[data-el="position-depot-name"]').value = "TR";
    global.fetch
      .mockResolvedValueOnce(createdDepotPrefill())
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
  }

  it("renames again by id when the rename response was lost", async () => {
    // Looking "Trade Republic" up would miss it and post "TR" into a 409.
    await loseRenameResponse();

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/depots/7",
      "/api/portfolio/positions",
    ]);
    const [, renameInit] = retryCalls[0];
    expect(renameInit.method).toBe("PATCH");
    expect(JSON.parse(renameInit.body)).toEqual({ name: "TR" });
    expect(lastBody().depot_id).toBe(7);
  });

  it("renames back when the name reverts after a lost rename", async () => {
    // The server may hold "TR" now, even though the form matches the create.
    await loseRenameResponse();
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const [[url, renameInit]] = global.fetch.mock.calls.slice(callsBefore);
    expect(url).toBe("/api/portfolio/depots/7");
    expect(JSON.parse(renameInit.body)).toEqual({ name: "Trade Republic" });
    expect(lastBody().depot_id).toBe(7);
  });

  // The rename of created depot 7 to "TR" is refused, so the depots re-list.
  // Returns the call count before the retry, to slice off its requests.
  async function refuseRename() {
    await failFirstDepotAttempt();
    document.querySelector('[data-el="position-depot-name"]').value = "TR";
    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(createdDepotPrefill())
      .mockResolvedValueOnce(
        jsonResponse(
          { success: false, error: "A depot named 'TR' already exists" },
          { ok: false, status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          prefill({
            depots: [
              { id: 1, name: "TR", positions: [] },
              { id: 7, name: "Trade Republic", positions: [] },
            ],
          }),
        ),
      );
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
    return callsBefore;
  }

  it("reports a refused rename and adds no position", async () => {
    const callsBefore = await refuseRename();

    expect(showErrorToast).toHaveBeenCalledWith(
      "A depot named 'TR' already exists",
    );
    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/depots/7",
      "/api/portfolio/snapshot/new",
    ]);
    expect(depotSelect().querySelector('option[value="7"]').textContent).toBe(
      "Trade Republic",
    );
    expect(depotSelect().value).toBe("new");

    // The created depot is picked under the name the server kept.
    depotSelect().value = "7";
    const pickCallsBefore = global.fetch.mock.calls.length;
    global.fetch.mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const pickCalls = global.fetch.mock.calls.slice(pickCallsBefore);
    expect(pickCalls.map(([url]) => url)).toEqual(["/api/portfolio/positions"]);
    expect(lastBody().depot_id).toBe(7);
  });

  it("creates a second depot after the offered one was picked", async () => {
    // Renaming depot 7 instead would drop the depot the user chose.
    await refuseRename();
    depotSelect().value = "7";
    global.fetch.mockResolvedValueOnce(
      jsonResponse(
        { success: false, error: "Server error" },
        { ok: false, status: 500 },
      ),
    );
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    depotSelect().value = "new";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Scalable";
    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 8 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/depots",
      "/api/portfolio/positions",
    ]);
    expect(JSON.parse(retryCalls[0][1].body)).toEqual({ name: "Scalable" });
    expect(lastBody().depot_id).toBe(8);
  });

  it("creates the depot again when the one being renamed was deleted", async () => {
    // Renaming depot 7 again would hit the same 404 on every retry.
    await failFirstDepotAttempt();
    document.querySelector('[data-el="position-depot-name"]').value = "TR";

    global.fetch
      .mockResolvedValueOnce(createdDepotPrefill())
      .mockResolvedValueOnce(
        jsonResponse(
          { success: false, error: "Depot not found" },
          { ok: false, status: 404 },
        ),
      )
      .mockResolvedValueOnce(jsonResponse(prefill({ depots: [] })));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith("Depot not found");
    expect(depotSelect().value).toBe("new");

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 8 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/depots",
      "/api/portfolio/positions",
    ]);
    expect(JSON.parse(retryCalls[0][1].body)).toEqual({ name: "TR" });
    expect(lastBody().depot_id).toBe(8);
  });

  // The depot request never answers; whether the server wrote it is unknown.
  async function loseDepotResponse(
    payload = prefill({ depots: [] }),
    init = undefined,
  ) {
    await openPositionForm(payload, init);
    depotSelect().value = "new";
    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";
    global.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
  }

  it("adopts a depot created by a request whose response was lost", async () => {
    // Posting it again would only hit the duplicate-name error.
    await loseDepotResponse();

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(createdDepotPrefill())
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/positions",
    ]);
    expect(lastBody().depot_id).toBe(7);
  });

  it("posts the depot again when the lost request never created it", async () => {
    await loseDepotResponse();

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse(prefill({ depots: [] })))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 7 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/depots",
      "/api/portfolio/positions",
    ]);
    expect(lastBody().depot_id).toBe(7);
  });

  it("never adopts a depot that existed before the lost request", async () => {
    // Depot 1 is already named "Trade Republic", so the lost create was refused.
    await loseDepotResponse(prefill());
    document.querySelector('[data-el="position-depot-name"]').value = "TR";

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse(prefill()))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 7 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/depots",
      "/api/portfolio/positions",
    ]);
    expect(lastBody().depot_id).toBe(7);
  });

  it("never renames a depot with positions when the list failed to load", async () => {
    // The select holds only "New depot…", so it cannot tell depot 1 existed.
    await loseDepotResponse(prefill(), { ok: false, status: 500 });
    document.querySelector('[data-el="position-depot-name"]').value = "TR";

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse(prefill()))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 7 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/depots",
      "/api/portfolio/positions",
    ]);
    expect(retryCalls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    expect(lastBody().depot_id).toBe(7);
  });

  it("never renames a depot with only sold positions when the list failed to load", async () => {
    // The prefill omits sold positions, so depot 1 looks as empty as a new one.
    const soldOnlyPrefill = () =>
      prefill({ depots: [{ id: 1, name: "Trade Republic", positions: [] }] });
    await loseDepotResponse(soldOnlyPrefill(), { ok: false, status: 500 });
    document.querySelector('[data-el="position-depot-name"]').value = "TR";

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch
      .mockResolvedValueOnce(jsonResponse(soldOnlyPrefill()))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 7 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/snapshot/new",
      "/api/portfolio/depots",
      "/api/portfolio/positions",
    ]);
    expect(retryCalls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    expect(JSON.parse(retryCalls[1][1].body)).toEqual({ name: "TR" });
    expect(lastBody().depot_id).toBe(7);
  });

  it("keeps a created depot selected when the position is refused", async () => {
    // A retry must not post the depot a second time: its name is taken now.
    await openPositionForm(prefill({ depots: [] }));
    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    document.querySelector('[data-el="position-depot-name"]').value =
      "Trade Republic";
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 7 }))
      .mockResolvedValueOnce(
        jsonResponse(
          { success: false, error: "Failed to add position" },
          { ok: false, status: 500 },
        ),
      );

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(depotSelect().value).toBe("7");
    expect(
      document
        .querySelector('[data-el="position-depot-new"]')
        .classList.contains("is-hidden"),
    ).toBe(true);

    const callsBefore = global.fetch.mock.calls.length;
    global.fetch.mockResolvedValueOnce(jsonResponse({ success: true, id: 21 }));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    const retryCalls = global.fetch.mock.calls.slice(callsBefore);
    expect(retryCalls.map(([url]) => url)).toEqual([
      "/api/portfolio/positions",
    ]);
    expect(lastBody().depot_id).toBe(7);
  });

  it("reports a duplicate name instead of adding a second one", async () => {
    await openPositionForm();
    document.querySelector('[data-el="position-name"]').value =
      "MSCI World SRI";
    global.fetch.mockResolvedValueOnce(
      jsonResponse(
        {
          success: false,
          error:
            "A position named 'MSCI World SRI' already exists in this depot",
        },
        { ok: false, status: 409 },
      ),
    );

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(showErrorToast).toHaveBeenCalledWith(
      "A position named 'MSCI World SRI' already exists in this depot",
    );
    expect(positionOverlay().classList.contains("active")).toBe(true);
  });

  it("refetches the snapshot prefill when opened from the form", async () => {
    // A position added mid-entry has to appear in the form still being filled
    // in, so the prefill is reloaded together with the view behind it.
    await openForm();
    await chooseDate("2019-12-27");
    type(fieldOf(10, "value"), "950");
    global.fetch.mockResolvedValueOnce(jsonResponse(prefill()));
    document
      .querySelector(
        '[data-el="portfolio-snapshot-modal"] [data-action="add-position"]',
      )
      .click();
    await flushUi();

    document.querySelector('[data-el="position-name"]').value = "Nvidia";
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 22 }))
      .mockResolvedValueOnce(jsonResponse(prefillOn("2019-12-27")));

    document.querySelector('[data-el="position-save"]').click();
    await flushUi();

    expect(lastRequest()[0]).toBe(
      "/api/portfolio/snapshot/new?date=2019-12-27",
    );
    expect(loadPortfolio).toHaveBeenCalledTimes(1);
    // Backfilling a skipped week is exactly when a position turns up missing,
    // so the reload keeps the chosen week and what was typed so far.
    expect(dateInput().value).toBe("2019-12-27");
    expect(fieldOf(10, "value").value).toBe("950");
    expect(deltaOf(10).textContent).toBe("+50.00");
  });

  it("shows an added position in the view once the reloaded form is cancelled", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(jsonResponse(prefill()));
    document
      .querySelector(
        '[data-el="portfolio-snapshot-modal"] [data-action="add-position"]',
      )
      .click();
    await flushUi();

    document.querySelector('[data-el="position-name"]').value = "Nvidia";
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id: 22 }))
      .mockResolvedValueOnce(jsonResponse(prefill()));
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
    snapshotOverlay().querySelector('[data-action="cancel"]').click();

    expect(lastRequest()[0]).toBe(
      "/api/portfolio/snapshot/new?date=2020-01-06",
    );
    expect(loadPortfolio).toHaveBeenCalledTimes(1);
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
  });

  it("lets a running save finish before an added position reloads the form", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(jsonResponse(prefill()));
    document
      .querySelector(
        '[data-el="portfolio-snapshot-modal"] [data-action="add-position"]',
      )
      .click();
    await flushUi();

    document.querySelector('[data-el="position-name"]').value = "Nvidia";
    let answerPosition;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPosition = resolve;
      }),
    );
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
    // Esc while the position POST is out, then back to the snapshot form.
    positionOverlay().querySelector(".modal-close").click();

    let answerPost;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPost = resolve;
      }),
    );
    saveButton().click();
    await flushUi();
    const requests = global.fetch.mock.calls.length;

    answerPosition(jsonResponse({ success: true, id: 22 }));
    await flushUi();
    expect(global.fetch).toHaveBeenCalledTimes(requests);
    expect(saveButton().disabled).toBe(true);

    answerPost(jsonResponse({ success: true }));
    await flushUi();
    expect(global.fetch).toHaveBeenCalledTimes(requests);
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
    expect(showNoticeToast).toHaveBeenCalledWith("Snapshot saved");
  });

  it("reloads the view, not the closed form, once an added position lands", async () => {
    await openForm();
    global.fetch.mockResolvedValueOnce(jsonResponse(prefill()));
    document
      .querySelector(
        '[data-el="portfolio-snapshot-modal"] [data-action="add-position"]',
      )
      .click();
    await flushUi();

    document.querySelector('[data-el="position-name"]').value = "Nvidia";
    let answerPosition;
    global.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPosition = resolve;
      }),
    );
    document.querySelector('[data-el="position-save"]').click();
    await flushUi();
    // Esc while the position POST is out, then cancel the snapshot form.
    positionOverlay().querySelector(".modal-close").click();
    snapshotOverlay().querySelector('[data-action="cancel"]').click();
    const requests = global.fetch.mock.calls.length;

    answerPosition(jsonResponse({ success: true, id: 22 }));
    await flushUi();

    expect(global.fetch).toHaveBeenCalledTimes(requests);
    expect(loadPortfolio).toHaveBeenCalledTimes(1);
    expect(snapshotOverlay().classList.contains("active")).toBe(false);
  });

  it("suggests a date again on a fresh open", async () => {
    await openForm();
    await chooseDate("2019-12-27");
    closeSnapshotModal();

    await openForm();

    expect(dateInput().value).toBe("2020-01-06");
  });
});
