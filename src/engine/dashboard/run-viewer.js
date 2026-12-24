import { badge } from "./app/badges.js";
import { emptyState, link, el as make } from "./app/dom.js";
import { clearButton, setControl, syncClear } from "./app/filters.js";
import { readJson } from "./app/resource.js";
import { hrefFor } from "./app/route.js";
import {
  comparable,
  compareRuns,
  describeWindow,
  downloadName,
  eventMatches,
  firstErrorIndex,
  formatSpan,
  isError,
  kindCounts,
  MAX_EVENTS,
  runAftermath,
  runOutcome,
  toJson,
} from "./app/run-core.js";

(() => {
  const get = (id) => document.getElementById(id);
  const RUN_ID =
    /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  let selected = null;
  let cursor = 0;
  let before = null;
  let olderLoaded = false;
  let events = [];
  let busy = false;
  let pending = false;
  let pendingOlder = false;
  let generation = 0;
  let tailing = -1;
  // The generation whose run the server no longer has.
  let missing = -1;
  let viewActive = false;
  let filterKey = null;
  let urlRun = null;
  let revealRun = null;
  // The one row of the list that Tab reaches; the arrow keys move it.
  let tabRun = null;
  const buttons = new Map();
  const runs = new Map();
  // Timeline tools: type chips, text search, the run header for exports and
  // the second run for a comparison. All of it works on loaded events only.
  const activeKinds = new Set();
  const chips = new Map();
  let meta = null;
  let query = "";
  const COMPARE_MAX_PAGES = 60;
  const TAIL_PAGE = 100;
  let other = null;
  let otherToken = 0;
  // The in-flight comparison read, so leaving the view or closing the panel
  // stops its requests instead of only ignoring their answers.
  let otherAbort = null;
  function cancelOther() {
    otherToken++;
    otherAbort?.abort();
    otherAbort = null;
  }

  const setText = (id, text) => {
    const node = get(id);
    if (node.textContent !== text) node.textContent = text;
  };
  const anchor = (view, params, text, className) =>
    link(hrefFor(view, params), text, className);
  // A timeline is read against logs, so it shows exact times rather than the
  // relative ones of the other views. One formatter (app/time.js) prints both.
  const stamp = (value) => window.crewplane.formatTime(value);
  const two = (value) => String(value).padStart(2, "0");
  const clockOf = (at) => `${two(at.getHours())}:${two(at.getMinutes())}`;
  const dayOf = (at) =>
    at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  /** A run's start in the history: short, with the exact time as text. */
  function startNode(value) {
    const at = new Date(value);
    if (!Number.isFinite(at.getTime())) return make("span", stamp(value));
    const node = make("time", undefined, "time");
    node.dateTime = at.toISOString();
    const today = at.toDateString() === new Date().toDateString();
    node.append(
      make(
        "span",
        today ? clockOf(at) : `${dayOf(at)} ${clockOf(at)}`,
        "time-relative",
      ),
      make("span", ` (${stamp(value)})`, "time-exact"),
    );
    return node;
  }
  /** The time gutter of the log: `syncGutter` hides what the row above says. */
  function gutterNode(value) {
    const at = new Date(value);
    const node = make("time", undefined, "timeline-time");
    if (!Number.isFinite(at.getTime())) {
      node.textContent = "no time";
      return node;
    }
    node.dateTime = at.toISOString();
    node.append(
      make("span", dayOf(at), "timeline-date"),
      " ",
      make("span", `${clockOf(at)}:${two(at.getSeconds())}`, "timeline-clock"),
    );
    return node;
  }
  const timelinePlaceholder = (text) => {
    const list = get("run-events");
    // A failed read repeats: the same answer must not be a new node each time.
    if (list.querySelector(".timeline-empty")?.textContent === text) return;
    list.replaceChildren(make("li", text, "timeline-empty"));
  };
  function copyLine(e) {
    return `${e.at} #${e.sequence} [${e.channel}] ${e.kind}${e.tool ? ` · ${e.tool}` : ""}${e.status ? ` · ${e.status}` : ""} · ${e.message}${e.model ? ` · model ${e.model}` : ""}${e.effort ? ` · effort ${e.effort}` : ""}${e.inputTokens !== null ? ` · input ${e.inputTokens}` : ""}${e.outputTokens !== null ? ` · output ${e.outputTokens}` : ""}`;
  }
  const count = (value) => value.toLocaleString("en-US");
  function eventRow(e) {
    const failed = isError(e);
    const row = make(
      "li",
      undefined,
      `timeline-row kind-${e.kind}${failed ? " is-failed" : ""}`,
    );
    row.dataset.sequence = String(e.sequence);
    row.dataset.kind = e.kind;
    const body = make("div", undefined, "timeline-body");
    if (e.tool) body.append(make("span", e.tool, "mono timeline-tool"));
    // The type may already say it: a tool that starts is running.
    const said =
      e.status === e.kind ||
      (e.kind === "tool-start" && e.status === "running");
    if (e.status && !said)
      body.append(make("span", e.status, "timeline-status"));
    body.append(make("span", e.message, "timeline-message"));
    const details = [];
    if (e.model) details.push(`model ${e.model}`);
    if (e.effort) details.push(`effort ${e.effort}`);
    if (e.inputTokens !== null) details.push(`input ${count(e.inputTokens)}`);
    if (e.outputTokens !== null)
      details.push(`output ${count(e.outputTokens)}`);
    if (e.channel !== "system") details.push(e.channel);
    if (details.length)
      body.append(make("span", details.join(" · "), "timeline-details"));
    const timed = e.durationMs !== null && e.durationMs !== undefined;
    row.append(
      gutterNode(e.at),
      make("span", e.kind, "timeline-kind"),
      body,
      make("span", timed ? formatSpan(e.durationMs) : "", "timeline-duration"),
      make("span", `#${e.sequence}`, "timeline-seq"),
    );
    return row;
  }
  /**
   * Over the rows on screen: a time is printed once, a date when it changes,
   * and a tool's start and its finish right below it read as one strip.
   */
  function syncGutter(rows) {
    let day = null;
    let clock = null;
    let above = null;
    for (const [row, event] of rows) {
      const at = new Date(event.at);
      const today = at.toDateString();
      const now = Math.floor(at.getTime() / 1000);
      row.classList.toggle("is-new-day", today !== day);
      row.classList.toggle("is-same-time", today === day && now === clock);
      row.classList.toggle(
        "is-pair-end",
        event.kind === "tool-finish" &&
          above?.kind === "tool-start" &&
          above.tool === event.tool,
      );
      day = today;
      clock = now;
      above = event;
    }
  }
  function renderSummary(meta, incomplete) {
    const summary = get("run-summary");
    // Rebuild links only on change so polling never drops keyboard focus.
    const signature = JSON.stringify([
      meta.runId,
      meta.status,
      meta.outcome,
      meta.finalState,
    ]);
    if (summary.dataset.signature !== signature) {
      const tags = make("div", undefined, "detail-tags");
      tags.append(
        badge(...runOutcome(meta)),
        anchor("agents", { agent: meta.lane }, meta.lane),
        meta.task
          ? anchor("tasks", { task: meta.task }, meta.task, "mono")
          : make("span", "coordination", "mono"),
        make("span", meta.harness),
        make("span", `started ${stamp(meta.startedAt)}`, "count"),
        make("span", runAftermath(meta), "count"),
      );
      // Evidence captured for this run's task (filtered gallery, with a count).
      const evidence = meta.task
        ? window.crewplane.evidenceLink?.(meta.task, "Task evidence")
        : null;
      if (evidence) tags.append(evidence);
      summary.replaceChildren(tags);
      summary.dataset.signature = signature;
      // The operator-controls layer (when enabled) offers actions per run.
      window.dispatchEvent(
        new CustomEvent("crewplane-run-selected", {
          detail: { lane: meta.lane, runId: meta.runId },
        }),
      );
    }
    let text = `${meta.runId} · ${meta.events} retained events`;
    if (meta.truncated) text += " · TRUNCATED at storage cap";
    if (meta.events > MAX_EVENTS) text += ` · showing the latest ${MAX_EVENTS}`;
    text += ". Payloads filtered; retention may remove older runs.";
    if (incomplete) text += " Partial or malformed records omitted.";
    setText("run-note", text);
  }
  function appendEvents(fresh) {
    const list = get("run-events");
    if (!fresh.length) return;
    const position = list.scrollTop;
    if (list.querySelector(".timeline-empty")) list.replaceChildren();
    list.append(...fresh.map(eventRow));
    while (list.children.length > MAX_EVENTS) list.firstElementChild.remove();
    list.scrollTop = get("run-follow").checked ? list.scrollHeight : position;
  }
  const text = (node, value) => {
    if (node.textContent !== value) node.textContent = value;
  };
  // Hide rows that do not pass the chips and the search; the rows themselves
  // are the loaded events (at most 500), so this stays cheap.
  function applyFilter() {
    const list = get("run-events");
    const bySequence = new Map(events.map((event) => [event.sequence, event]));
    const shown = [];
    for (const row of list.children) {
      const event = bySequence.get(Number(row.dataset.sequence));
      if (!event) continue;
      const visible = eventMatches(event, activeKinds, query);
      row.hidden = !visible;
      if (visible) shown.push([row, event]);
    }
    syncGutter(shown);
    const filtering = activeKinds.size > 0 || query.trim() !== "";
    text(
      get("run-filter-status"),
      !events.length
        ? ""
        : filtering
          ? shown.length
            ? `Showing ${shown.length} of ${events.length} loaded events`
            : "No loaded events match this filter."
          : `${events.length} loaded events`,
    );
  }
  const visibleEvents = () =>
    events.filter((event) => eventMatches(event, activeKinds, query));
  function syncChips() {
    const container = get("run-kinds");
    const counts = kindCounts(events);
    for (const [kind, count] of counts) {
      let chip = chips.get(kind);
      if (!chip) {
        chip = make("button", undefined, "chip");
        chip.type = "button";
        chip.dataset.kind = kind;
        chip.append(make("span", kind), make("span", "", "chip-count"));
        chip.addEventListener("click", () => {
          if (activeKinds.has(kind)) activeKinds.delete(kind);
          else activeKinds.add(kind);
          chip.setAttribute("aria-pressed", String(activeKinds.has(kind)));
          applyFilter();
        });
        chip.setAttribute("aria-pressed", String(activeKinds.has(kind)));
        chips.set(kind, chip);
      }
      text(chip.lastElementChild, String(count));
    }
    // Chips follow the canonical order; add or move only what changed.
    counts.forEach(([kind], index) => {
      const chip = chips.get(kind);
      if (container.children[index] !== chip)
        container.insertBefore(chip, container.children[index] ?? null);
    });
  }
  function syncTools() {
    const has = events.length > 0;
    get("run-search").disabled = !has;
    get("run-copy-json").disabled = !has;
    get("run-download-json").disabled = !has;
    get("run-first-error").disabled = firstErrorIndex(events) === -1;
    get("run-compare-toggle").disabled = !selected || !meta;
    syncChips();
    applyFilter();
    if (!get("run-compare").hidden) renderCompare();
  }
  function jumpToFirstError() {
    const index = firstErrorIndex(events);
    if (index === -1) return;
    const target = events[index];
    // A filter that hides the error would make the jump land nowhere.
    if (!eventMatches(target, activeKinds, query)) {
      activeKinds.clear();
      for (const chip of chips.values())
        chip.setAttribute("aria-pressed", "false");
      get("run-search").value = "";
      query = "";
      applyFilter();
    }
    get("run-follow").checked = false;
    const row = get("run-events").querySelector(
      `[data-sequence="${target.sequence}"]`,
    );
    if (!row) return;
    for (const old of get("run-events").querySelectorAll(".is-target"))
      old.classList.remove("is-target");
    row.classList.add("is-target");
    row.tabIndex = -1;
    row.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
    text(get("run-filter-status"), `Jumped to event #${target.sequence}`);
  }
  async function copyJson() {
    const shown = visibleEvents();
    const filter =
      activeKinds.size || query.trim() ? { kinds: activeKinds, query } : null;
    try {
      await navigator.clipboard.writeText(toJson(meta, shown, filter));
      text(get("run-filter-status"), `Copied ${shown.length} events as JSON`);
    } catch {
      text(get("run-filter-status"), "Copy unavailable; use Download JSON");
    }
  }
  function downloadJson() {
    const shown = visibleEvents();
    const filter =
      activeKinds.size || query.trim() ? { kinds: activeKinds, query } : null;
    const blob = new Blob([toJson(meta, shown, filter)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = make("a");
    anchor.href = url;
    anchor.download = downloadName(meta?.runId);
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    text(get("run-filter-status"), `Downloaded ${shown.length} events as JSON`);
  }

  // Comparison of the selected run with another one of the same task or agent.
  // What the panel was drawn from: a following run is read every few seconds,
  // and tables rebuilt for nothing lose their scroll position and focus.
  let compared = null;
  function clearCompare() {
    compared = null;
    get("run-compare-body").replaceChildren();
  }
  function closeCompare(restoreFocus) {
    other = null;
    cancelOther();
    get("run-compare").hidden = true;
    get("run-compare-toggle").setAttribute("aria-expanded", "false");
    clearCompare();
    text(get("run-compare-status"), "");
    if (restoreFocus) get("run-compare-toggle").focus();
  }
  function fillCompareChoices() {
    const select = get("run-compare-select");
    const current = runs.get(selected) ?? meta;
    const choices = comparable(current, [...runs.values()]);
    select.replaceChildren(new Option("Choose a run…", ""));
    for (const run of choices)
      select.add(
        new Option(
          `${run.lane} · ${run.task ?? "coordination"} · ${runOutcome(run)[0]} · ${stamp(run.startedAt)}`,
          run.runId,
        ),
      );
    text(
      get("run-compare-status"),
      choices.length
        ? `Choose another run. The latest ${MAX_EVENTS} events of each run are compared.`
        : "No other loaded run shares this task or agent. Use Older runs to load more.",
    );
  }
  async function loadOther(id) {
    cancelOther();
    const token = otherToken;
    const controller = new AbortController();
    otherAbort = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(10000),
    ]);
    other = null;
    clearCompare();
    if (!RUN_ID.test(id)) return;
    text(get("run-compare-status"), "Loading the other run…");
    // Both runs are compared over their LATEST events, the window this page
    // keeps for the selected run: page through the whole run (bounded) and
    // keep a rolling tail, so a long run is not judged by its first 500.
    let loaded = [];
    let total = 0;
    let after = 0;
    let complete = false;
    try {
      for (let page = 0; page < COMPARE_MAX_PAGES; page++) {
        const value = await readJson(
          `/api/runs/${encodeURIComponent(id)}?after=${after}&limit=100`,
          { signal },
        );
        if (token !== otherToken) return;
        total += value.events.length;
        loaded = loaded.concat(value.events).slice(-MAX_EVENTS);
        if (!value.events.length || value.nextCursor === after) {
          complete = true;
          break;
        }
        after = value.nextCursor;
      }
    } catch (error) {
      if (token === otherToken)
        text(
          get("run-compare-status"),
          error.status === 404
            ? "The other run is no longer retained."
            : error.message,
        );
      return;
    }
    if (otherAbort === controller) otherAbort = null;
    other = { id, events: loaded, total, complete };
    renderCompare();
  }
  const cell = (tag, value, className) => make(tag, String(value), className);
  function table(caption, heads, rows, numeric = false) {
    const node = make(
      "table",
      undefined,
      `compare-table${numeric ? " is-numeric" : ""}`,
    );
    node.append(make("caption", caption));
    const head = make("tr");
    for (const title of heads) {
      const th = make("th", title, "compare-cell");
      th.scope = "col";
      head.append(th);
    }
    const thead = make("thead");
    thead.append(head);
    node.append(thead);
    const body = make("tbody");
    for (const row of rows) {
      const tr = make("tr");
      if (!Array.isArray(row) && row.className) tr.className = row.className;
      (Array.isArray(row) ? row : row.cells).forEach((value, index) => {
        const td =
          index === 0
            ? make("th", String(value), "compare-cell")
            : cell("td", value, "compare-cell");
        if (index === 0) td.scope = "row";
        tr.append(td);
      });
      body.append(tr);
    }
    node.append(body);
    const scroller = make("div", undefined, "compare-scroll");
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", caption);
    scroller.append(node);
    return scroller;
  }
  function renderCompare() {
    if (!other) return;
    const drawnFrom = JSON.stringify([
      generation,
      cursor,
      meta?.events,
      other.id,
    ]);
    if (drawnFrom === compared) return;
    compared = drawnFrom;
    const result = compareRuns(events, other.events, {
      a: meta?.events,
      b: other.total,
      bAtLeast: !other.complete,
    });
    const { a, b } = result.total;
    const sign = (value) => (value > 0 ? `+${value}` : String(value));
    const body = get("run-compare-body");
    const thisId = meta?.runId ?? "selected run";
    const summary = table(
      "Totals",
      ["Measure", "This run", "Other run", "Difference"],
      [
        ["Events", a.events, b.events, sign(b.events - a.events)],
        ["Errors", a.errors, b.errors, sign(b.errors - a.errors)],
        [
          "Time from first to last event",
          formatSpan(a.spanMs),
          formatSpan(b.spanMs),
          a.spanMs === null || b.spanMs === null
            ? "not recorded"
            : formatSpan(b.spanMs - a.spanMs),
        ],
        [
          "Tool time reported",
          formatSpan(a.toolMs),
          formatSpan(b.toolMs),
          formatSpan(b.toolMs - a.toolMs),
        ],
        [
          "Input tokens",
          a.inputTokens,
          b.inputTokens,
          sign(b.inputTokens - a.inputTokens),
        ],
        [
          "Output tokens",
          a.outputTokens,
          b.outputTokens,
          sign(b.outputTokens - a.outputTokens),
        ],
      ],
      true,
    );
    const kinds = table(
      "Events by type",
      ["Type", "This run", "Other run", "Difference"],
      result.byKind.map((row) => ({
        cells: [row.kind, row.a, row.b, sign(row.diff)],
        className: row.diff ? "is-different" : "",
      })),
      true,
    );
    const aligned = table(
      "Events side by side, by position",
      ["Position", "This run", "Other run", "Same type"],
      result.rows.map((row) => ({
        cells: [
          row.index + 1,
          row.a || "(none)",
          row.b || "(none)",
          row.same ? "yes" : "no",
        ],
        className: row.same ? "" : "is-different",
      })),
    );
    const first = make(
      "p",
      result.firstDifference === -1
        ? "The two runs have the same event types in the same order."
        : `The runs first differ at position ${result.firstDifference + 1}.`,
      "note",
    );
    const scope = make("p", describeWindow(result.window), "note");
    scope.id = "run-compare-window";
    body.replaceChildren(scope, first, summary, kinds, aligned);
    text(
      get("run-compare-status"),
      `Comparing ${thisId} with ${other.id}: ${a.events} and ${b.events} events compared.${other.complete ? "" : " The other run is longer than the page reads; its earliest events were not counted."}`,
    );
  }
  async function tail() {
    if (!selected || tailing === generation || missing === generation) return;
    const run = generation;
    const id = selected;
    tailing = run;
    try {
      // One read returns at most 100 events, oldest first. Read on until the
      // latest is here (a run keeps at most MAX_EVENTS), so following, the
      // search and the exports never work on the first part only.
      let more = true;
      for (let page = 0; more && page < MAX_EVENTS / TAIL_PAGE; page++) {
        const value = await readJson(
          `/api/runs/${encodeURIComponent(id)}?after=${cursor}&limit=${TAIL_PAGE}`,
        );
        if (run !== generation) return;
        events.push(...value.events);
        events = events.slice(-MAX_EVENTS);
        cursor = value.nextCursor;
        appendEvents(value.events);
        meta = value.meta;
        renderSummary(value.meta, value.incomplete);
        syncTools();
        more = value.events.length === TAIL_PAGE;
      }
      if (!events.length)
        timelinePlaceholder("No events retained for this run.");
    } catch (error) {
      // Only this run's timeline failed: the list has its own status line.
      if (run !== generation) return;
      const gone = error.status === 404;
      // A run that is not even listed was pruned or never existed; asking
      // again every few seconds cannot bring it back.
      if (gone && !runs.has(id)) missing = run;
      const message = gone
        ? "Selected run unavailable or no longer retained"
        : error.message;
      if (events.length)
        setText("run-note", `Showing what was loaded before. ${message}`);
      else timelinePlaceholder(message);
    } finally {
      if (tailing === run) tailing = -1;
    }
  }
  function runRow(run) {
    const button = make("button", undefined, "run-row");
    button.type = "button";
    button.dataset.runId = run.runId;
    const title = make("span", undefined, "run-row-title");
    title.append(
      make("span", run.lane, "run-row-lane"),
      make("span", run.task ?? "coordination", "mono"),
      startNode(run.startedAt),
    );
    const meta = make("span", undefined, "run-row-meta");
    meta.append(badge(...runOutcome(run)), make("span", run.harness));
    button.append(title, meta);
    button.addEventListener("focus", () => setTabRun(run.runId));
    button.addEventListener("click", (event) => {
      const nav = window.crewplane;
      // Enter and Space click without a pointer: go on in the timeline.
      revealAlways = event.detail === 0;
      if (run.runId === selected) return showTimeline();
      revealRun = run.runId;
      nav.navigate(
        nav.hrefFor("runs", { ...nav.route.params, run: run.runId }),
      );
    });
    return button;
  }
  function setTabRun(id) {
    tabRun = id;
    const stop = buttons.has(id) ? id : [...buttons.keys()].sort().at(-1);
    for (const [key, button] of buttons)
      button.tabIndex = key === stop ? 0 : -1;
  }
  const MOVES = {
    ArrowDown: (at) => at + 1,
    ArrowUp: (at) => at - 1,
    Home: () => 0,
    End: (_, last) => last,
  };
  function moveInHistory(event) {
    const move = MOVES[event.key];
    if (!move || event.ctrlKey || event.metaKey || event.altKey) return;
    const rows = [...get("run-history").querySelectorAll(".run-row")];
    const at = rows.indexOf(document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    rows[move(at, rows.length - 1)]?.focus();
  }
  // On a narrow screen the timeline opens below the list, out of sight; from
  // the keyboard it is always the next place to be.
  let revealAlways = false;
  function showTimeline() {
    if (!revealAlways && !window.matchMedia("(max-width: 1100px)").matches)
      return;
    const heading = get("timeline-heading");
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start" });
  }
  const isFiltered = () => filterKey !== JSON.stringify(["", "", ""]);
  function renderHistory() {
    const history = get("run-history");
    const ordered = [...runs.values()].sort((a, b) =>
      a.runId < b.runId ? 1 : -1,
    );
    if (!ordered.length) {
      if (!history.querySelector(".empty-state")) {
        const filtered = isFiltered();
        const empty = emptyState(
          filtered ? "No runs match these filters." : "No runs recorded yet.",
        );
        if (filtered) empty.append(clearButton("runs"));
        history.replaceChildren(empty);
      }
      return;
    }
    history.querySelector(".empty-state")?.remove();
    ordered.forEach((run, index) => {
      let button = buttons.get(run.runId);
      if (!button) {
        button = runRow(run);
        buttons.set(run.runId, button);
      } else {
        const [label, tone] = runOutcome(run);
        const status = button.querySelector(".badge");
        status.className = `badge tone-${tone}`;
        text(status.lastElementChild, label);
      }
      button.setAttribute("aria-pressed", String(selected === run.runId));
      if (history.children[index] !== button)
        history.insertBefore(button, history.children[index] ?? null);
    });
    setTabRun(tabRun ?? selected);
  }
  function resetTimeline() {
    generation++;
    cursor = 0;
    events = [];
    meta = null;
    tailing = -1;
    activeKinds.clear();
    chips.clear();
    get("run-kinds").replaceChildren();
    get("run-search").value = "";
    query = "";
    closeCompare(false);
    syncTools();
    get("run-summary").replaceChildren();
    get("run-summary").removeAttribute("data-signature");
    window.dispatchEvent(
      new CustomEvent("crewplane-run-selected", { detail: null }),
    );
    setText("run-note", "");
    timelinePlaceholder("Select a run to see its timeline.");
  }
  function resetList() {
    pendingOlder = false;
    selected = null;
    before = null;
    olderLoaded = false;
    buttons.clear();
    runs.clear();
    get("run-history").replaceChildren();
    resetTimeline();
  }
  function selectRun(id) {
    selected = id;
    tabRun = id;
    resetTimeline();
    timelinePlaceholder("Loading run events…");
    renderHistory();
  }
  async function refresh(older = false) {
    if (busy) {
      pending = true;
      pendingOlder ||= older;
      return;
    }
    busy = true;
    pending = false;
    const startKey = filterKey;
    try {
      const query = new URLSearchParams({ limit: "20" });
      for (const [id, key] of [
        ["run-lane", "lane"],
        ["run-harness", "harness"],
        ["run-task", "task"],
      ])
        if (get(id).value) query.set(key, get(id).value);
      if (older && before) query.set("before", before);
      const value = await readJson(`/api/runs?${query}`);
      if (startKey !== filterKey) return;
      if (older || !olderLoaded) before = value.nextCursor;
      if (older) olderLoaded = true;
      get("run-more").disabled = !before;
      setText("run-more", before ? "Older runs" : "No older runs");
      for (const run of value.runs) runs.set(run.runId, run);
      if (viewActive && !selected && !urlRun && value.runs[0]) {
        const newest = value.runs[0].runId;
        selectRun(newest);
        // Reflect the automatic choice in the URL without a history entry,
        // but never while a navigation to another view is pending: the URL
        // already names that view and the hashchange event has not run yet,
        // so rewriting it would bounce the user back to Runs.
        if (window.location.hash.startsWith("#/runs")) {
          // urlRun is set first so the resulting route event is not a change.
          urlRun = newest;
          window.crewplane.setParams({ run: newest });
        }
      }
      renderHistory();
      // The list grows by pages, so the number is what is loaded, not a total.
      let status = `${runs.size}${before ? "+" : ""} ${isFiltered() ? "matching " : ""}${runs.size === 1 && !before ? "run" : "runs"}`;
      if (value.retentionLimited) status += " · older runs were pruned";
      if (value.incomplete) status += " · some records could not be read";
      setText("runs-status", status);
      if (!runs.size && !selected && !urlRun) {
        setText(
          "run-note",
          isFiltered()
            ? ""
            : "Runs appear here after the supervisor starts an agent.",
        );
        timelinePlaceholder("No runs to show yet.");
      }
      await tail();
    } catch (error) {
      setText(
        "runs-status",
        error.status === 400
          ? "Run history unavailable; check filters"
          : error.message,
      );
    } finally {
      busy = false;
      if (pending) {
        const olderRequested = pendingOlder;
        pendingOlder = false;
        refresh(olderRequested);
      }
    }
  }
  function syncRoute(route) {
    const wasActive = viewActive;
    viewActive = route.view === "runs";
    if (!viewActive) {
      // Leaving Runs ends a comparison still being read.
      if (otherAbort) {
        cancelOther();
        other = null;
        clearCompare();
        get("run-compare-select").value = "";
        text(
          get("run-compare-status"),
          "Comparison stopped. Choose a run to compare again.",
        );
      }
      return;
    }
    const { lane = "", harness = "", task = "", run = null } = route.params;
    syncClear("runs");
    setControl(get("run-lane"), lane);
    setControl(get("run-harness"), harness);
    setControl(get("run-task"), task);
    const key = JSON.stringify([lane, harness, task]);
    const filtersChanged = key !== filterKey;
    const runChanged = run !== urlRun;
    if (filtersChanged) {
      filterKey = key;
      resetList();
    }
    if (filtersChanged || runChanged) {
      urlRun = run;
      if (run && RUN_ID.test(run)) {
        selectRun(run);
        // After the page has settled on the new route.
        if (run === revealRun) requestAnimationFrame(showTimeline);
        revealRun = null;
      } else if (runChanged) {
        selected = null;
        resetTimeline();
        if (run) timelinePlaceholder("Unknown run id");
        renderHistory();
      }
    }
    if (filtersChanged || runChanged || !wasActive) refresh();
  }
  for (const [id, key] of [
    ["run-lane", "lane"],
    ["run-harness", "harness"],
    ["run-task", "task"],
  ])
    get(id).addEventListener("change", () => {
      window.crewplane.setParams({ [key]: get(id).value, run: undefined });
    });
  get("run-more").addEventListener("click", () => refresh(true));
  get("run-history").addEventListener("keydown", moveInHistory);
  get("run-follow").addEventListener("change", () => {
    if (get("run-follow").checked) {
      const list = get("run-events");
      list.scrollTop = list.scrollHeight;
    }
  });
  get("run-copy").addEventListener("click", () => {
    const text = events.map(copyLine).join("\n");
    if (!navigator.clipboard) {
      setText("run-copy-status", "Copy unavailable; select timeline text");
      return;
    }
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setText("run-copy-status", "Copied sanitized metadata excerpt");
      })
      .catch(() => {
        setText("run-copy-status", "Copy unavailable; select timeline text");
      });
  });
  get("run-search").addEventListener("input", () => {
    query = get("run-search").value;
    applyFilter();
  });
  get("run-first-error").addEventListener("click", jumpToFirstError);
  get("run-copy-json").addEventListener("click", copyJson);
  get("run-download-json").addEventListener("click", downloadJson);
  get("run-compare-toggle").addEventListener("click", () => {
    const section = get("run-compare");
    if (!section.hidden) {
      closeCompare(true);
      return;
    }
    section.hidden = false;
    get("run-compare-toggle").setAttribute("aria-expanded", "true");
    fillCompareChoices();
    get("run-compare-heading").focus();
  });
  get("run-compare-select").addEventListener("change", () => {
    const id = get("run-compare-select").value;
    if (id) loadOther(id);
    else {
      other = null;
      cancelOther();
      clearCompare();
    }
  });
  // The page-wide helper other views use to find loaded runs (palette).
  window.crewplane.loadedRuns = () => [...runs.values()];
  window.addEventListener("crewplane-route", (event) =>
    syncRoute(event.detail),
  );
  syncRoute(window.crewplane.route);
  setInterval(() => {
    if (viewActive && !document.hidden) refresh();
  }, 2500);
  document.addEventListener("visibilitychange", () => {
    if (viewActive && !document.hidden) refresh();
  });
})();
