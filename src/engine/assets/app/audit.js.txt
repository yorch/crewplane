// Control log (#/audit): the supervisor's bounded audit trail of operator
// commands (/api/control-log): the newest window first, older pages on
// request, up to a memory bound. Read-only. Refused, out-of-date and invalid
// commands are highlighted with text as well as colour; reason codes are
// explained in plain language where known and shown raw (as text) otherwise.

import {
  answerText,
  distinct,
  entryLinks,
  explainReason,
  filterEntries,
  HISTORY_MIN,
  isDecision,
  KEEP,
  laneChoices,
  missingDecision,
  needsAttention,
  outcomeCounts,
  outcomeInfo,
  PAGE,
  retentionNote,
  scopeLabel,
  seqStanding,
} from "./audit-core.js";
import {
  decisionShown,
  forgetDecision,
  loadDecision,
  loadOlderLog,
  logResource,
  lookedUp,
  lookUpCommand,
  recheckDecision,
} from "./aux.js";
import { badge } from "./badges.js";
import {
  closeLink,
  detailHeading,
  el,
  emptyState,
  fields,
  link,
} from "./dom.js";
import { clearButton, fillSelect, syncClear } from "./filters.js";
import { hrefFor } from "./route.js";
import { $, store } from "./store.js";
import { dataTable } from "./tables.js";
import { timeEl } from "./time.js";
import { errorPanel, loadingNote, staleNote } from "./view-parts.js";

const retry = () => logResource.load({ force: true });
/** After a click on a button that the next render removes: keep the focus in the pane. */
function redrawDetail() {
  $("audit-detail-title")?.focus();
  logResource.setData(logResource.state.data);
}
const view = {
  follow: true,
  frozenAt: null,
  shown: PAGE,
  filterKey: "",
  listKey: null,
  detailKey: null,
  olderBusy: false,
  olderMessage: null,
};
// Text is written only when it changed: re-setting identical text replaces the
// node, which a live region announces again on every poll.
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

export function setFollow(on) {
  view.follow = on;
  // Unfollowing freezes the list at what is on screen; newer commands are
  // counted, not inserted under the reader.
  view.frozenAt = on
    ? null
    : (logResource.state.data?.entries.at(-1)?.seq ?? 0);
  if (on) logResource.load({ force: true });
}

/** A command that did what it was asked says so in one line. */
const reasonCell = (entry) => {
  const reason = explainReason(entry);
  const attention = needsAttention(entry);
  const cell = el("div", undefined, "reason-cell");
  if (reason.known || attention || !reason.code)
    cell.append(
      el(
        "span",
        reason.text,
        reason.known ? "reason-text" : "reason-text is-unknown",
      ),
    );
  if (reason.code && (attention || !reason.known))
    cell.append(el("code", reason.code, "mono reason-code"));
  return cell;
};
const targetCell = (entry) => {
  const cell = el("div", undefined, "target-cell");
  cell.append(el("span", scopeLabel(entry.scope), "count"));
  const targets = entryLinks(entry);
  for (const target of targets) {
    const name = Object.values(target.params)[0];
    const anchor = link(
      hrefFor(target.view, target.params),
      name,
      "cross-link mono target-name",
    );
    anchor.dataset.focusKey = `audit-target:${entry.seq}:${target.view}`;
    cell.append(anchor);
  }
  if (!targets.length && entry.target)
    cell.append(el("span", entry.target, "mono target-name"));
  return cell;
};
const outcomeBadge = (entry) => {
  const info = outcomeInfo(entry.outcome);
  return badge(info.label, info.tone);
};

const detailHref = (entry) =>
  hrefFor("audit", { ...store.route.params, seq: String(entry.seq) });
const decisionCell = (entry) => {
  const cell = el("div", undefined, "target-cell");
  const read = link(detailHref(entry), "Question and note", "cross-link");
  read.dataset.focusKey = `audit-decision:${entry.seq}`;
  // The command number in the row's first cell says the same to a reader.
  read.setAttribute("aria-label", `Question and note of decision ${entry.seq}`);
  cell.append(el("span", entry.action), read);
  return cell;
};

/** One kept text, as text only: it was written by an agent or an operator. */
function keptBlock(label, kept, key, none) {
  const box = el("div", undefined, "agent-request");
  box.append(el("h3", label, "agent-request-label"));
  if (!kept?.text) {
    box.append(el("p", none, "note"));
    return box;
  }
  const text = el("p", kept.text, "agent-request-text");
  text.dataset.scrollKey = key;
  // Long text scrolls inside its box, so the keyboard must be able to reach it.
  if (kept.text.length > 400 || /(\n.*){8}/.test(kept.text)) {
    text.tabIndex = 0;
    text.setAttribute("role", "group");
    text.setAttribute("aria-label", label);
    text.dataset.focusKey = key;
  }
  box.append(text);
  if (kept.cut)
    box.append(
      el("p", "This text was longer than 16 KiB and was cut here.", "note"),
    );
  return box;
}

/** What was asked and answered, read when the details of a decision open. */
function decisionNodes(entry, model) {
  if (entry.action !== "resolve") return [];
  if (!isDecision(entry))
    return [
      el(
        "p",
        "This answer was not applied, so no agent got it and its text was not kept.",
        "note",
      ),
    ];
  if (!entry.id)
    return [el("p", missingDecision("absent", entry, model), "note")];
  const { status, decision, message } = decisionShown();
  if (status === "error") {
    const failed = el(
      "p",
      `The question and note could not be read. ${message ?? ""}`,
      "note",
    );
    const again = el("button", "Try again", "text-button");
    again.type = "button";
    again.dataset.focusKey = "audit-decision-retry";
    again.addEventListener("click", () => {
      loadDecision(entry.id);
      redrawDetail();
    });
    return [failed, again];
  }
  if (!decision)
    return [
      el(
        "p",
        status === "loading"
          ? "Reading the question and note…"
          : missingDecision(status, entry, model),
        "note",
      ),
    ];
  return [
    fields([
      ["Answer", answerText(decision)],
      ["Agent", decision.lane],
      ["Task", decision.task, "None: the agent's own coordination"],
    ]),
    keptBlock(
      decision.advisory ? "Review findings" : "Agent's request",
      decision.question,
      "audit-question",
      decision.question
        ? "The agent gave no details."
        : "Not recorded: the supervisor ended before it could save the request.",
    ),
    keptBlock(
      "Operator's note",
      decision.note,
      "audit-note-text",
      "The note was empty.",
    ),
    fields([
      ["Run that asked", decision.run && el("code", decision.run, "mono")],
      ["Pause id", decision.pauseId && el("code", decision.pauseId, "mono")],
    ]),
  ];
}

function entryRow(entry) {
  const selected = store.route.params.seq === String(entry.seq);
  const open = link(detailHref(entry), `#${entry.seq}`, "mono");
  open.dataset.focusKey = `audit:${entry.seq}`;
  open.setAttribute(
    "aria-label",
    isDecision(entry)
      ? `Open decision ${entry.seq}: question, answer and note`
      : `Open command ${entry.seq}`,
  );
  if (selected) open.setAttribute("aria-current", "true");
  return {
    key: String(entry.seq),
    selected,
    className: needsAttention(entry) ? "is-attention" : undefined,
    cells: [
      open,
      entry.at ? timeEl(entry.at) : null,
      entry.issuer,
      isDecision(entry) ? decisionCell(entry) : entry.action,
      targetCell(entry),
      outcomeBadge(entry),
      reasonCell(entry),
    ],
  };
}

function summaryLine(model) {
  const counts = outcomeCounts(model.entries);
  const line = el("div", undefined, "audit-summary");
  for (const key of ["applied", "noop", "refused", "stale", "invalid"]) {
    if (!counts[key]) continue;
    const info = outcomeInfo(key);
    const anchor = link(
      hrefFor("audit", { ...store.route.params, outcome: key, seq: undefined }),
      undefined,
      "legend-link",
    );
    anchor.append(
      badge(info.label, info.tone),
      el("span", String(counts[key]), "count"),
    );
    line.append(anchor);
  }
  if (counts.unknown)
    line.append(
      badge(`${counts.unknown} with an unrecognised outcome`, "unknown"),
    );
  return line;
}

const gone = (seq) =>
  emptyState(
    "This command is no longer retained.",
    `The supervisor keeps a history of at least ${HISTORY_MIN.toLocaleString("en-US")} commands within 4 MiB on disk, so older entries are discarded. Command #${seq} is not in it.`,
  );

function detailPane(model) {
  const pane = $("audit-detail");
  const split = $("audit-split");
  const seq = store.route.params.seq;
  split.classList.toggle("has-detail", Boolean(seq));
  pane.hidden = !seq;
  const number = /^\d{1,9}$/.test(seq ?? "") ? Number(seq) : null;
  const standing = model ? seqStanding(model, number) : "unknown";
  // A command older than the loaded list may be in the history: ask for it
  // alone (never a hole in the list, which would make older pages skip rows).
  if (standing === "lookup" && lookedUp().seq !== number) lookUpCommand(number);
  const looked = standing === "lookup" ? lookedUp() : null;
  const shown =
    (seq && model?.entries.find((c) => String(c.seq) === seq)) ||
    (looked?.status === "found" ? looked.entry : null);
  if (!shown || !isDecision(shown)) forgetDecision();
  else if (shown.id && decisionShown().id !== shown.id) loadDecision(shown.id);
  const key = JSON.stringify([
    seq,
    decisionShown().status,
    Boolean(model),
    shown ?? null,
    standing,
    looked ? [looked.seq, looked.status] : null,
    store.route.params,
  ]);
  if (key === view.detailKey) return;
  view.detailKey = key;
  if (!seq) {
    pane.replaceChildren();
    return;
  }
  const closeHref = hrefFor("audit", { ...store.route.params, seq: undefined });
  pane.setAttribute("aria-labelledby", "audit-detail-title");
  const entry = shown;
  if (!entry) {
    let body;
    if (!model)
      body = emptyState(
        "The control log is not loaded.",
        "Try again in a moment.",
      );
    else if (number === null)
      body = emptyState(
        "That is not a command number.",
        "Command numbers are whole numbers that start at 1.",
      );
    else if (standing === "lookup" && looked?.status !== "gone") {
      if (looked?.status === "error") {
        body = emptyState("The command could not be read.", looked.message);
        const again = el("button", "Try again", "text-button");
        again.type = "button";
        again.dataset.focusKey = "audit-lookup-retry";
        again.addEventListener("click", () => {
          lookUpCommand(number, true);
          view.detailKey = null;
          redrawDetail();
        });
        body.append(again);
      } else
        body = emptyState(
          `Looking up command #${seq}…`,
          "It is older than the commands loaded so far.",
        );
    } else if (standing === "unrecorded" || standing === "unknown")
      body = emptyState(
        "No command has been recorded with this number.",
        "Numbers start at 1 and rise by one for every command, so it has not been reached yet or never existed.",
      );
    else body = gone(seq);
    pane.replaceChildren(
      closeLink(closeHref, "Close command details"),
      detailHeading(`Command #${seq}`, "audit-detail-title"),
      body,
    );
    return;
  }
  const reason = explainReason(entry);
  const info = outcomeInfo(entry.outcome);
  const links = el("div", undefined, "detail-actions");
  for (const target of entryLinks(entry))
    links.append(
      link(
        hrefFor(target.view, target.params),
        { agents: "Open agent", tasks: "Open task", runs: "Open run" }[
          target.view
        ],
      ),
    );
  const nodes = [
    closeLink(closeHref, "Close command details"),
    detailHeading(`Command #${entry.seq}`, "audit-detail-title"),
    el(
      "p",
      `${info.label}: ${reason.text}`,
      needsAttention(entry) ? `audit-answer tone-${info.tone}` : "audit-answer",
    ),
    fields([
      ["Time", entry.at ? timeEl(entry.at) : null],
      ["Issued by", entry.issuer],
      ["Command", entry.action],
      [
        "Target",
        [scopeLabel(entry.scope), entry.target].filter(Boolean).join(" "),
      ],
      [
        "Reason code",
        reason.code ? el("code", reason.code, "mono") : null,
        "None recorded",
      ],
      ["Command id", entry.id ? el("code", entry.id, "mono") : null],
    ]),
  ];
  nodes.splice(3, 0, ...decisionNodes(entry, model));
  if (links.children.length) nodes.push(links);
  if (entry.outcome === "stale")
    nodes.push(
      el(
        "p",
        "A stale command is never applied. Open the agent, check its current state and issue the command again if it is still needed.",
        "note",
      ),
    );
  pane.replaceChildren(...nodes);
}

/**
 * What reaches further back: more of the loaded rows first, then (when the
 * server has older ones and the memory bound allows) the next older page.
 */
function olderNodes(model, moreLoaded) {
  const nodes = [];
  if (moreLoaded > 0) {
    const older = el(
      "button",
      `Show older commands (${moreLoaded} more)`,
      "more-button",
    );
    older.type = "button";
    older.dataset.focusKey = "audit-older";
    older.addEventListener("click", () => {
      view.shown += PAGE;
      renderAudit();
    });
    nodes.push(older);
  } else if (model.hasOlder && !model.capped) {
    const older = el(
      "button",
      view.olderBusy ? "Loading older commands…" : "Show older commands",
      "more-button",
    );
    older.type = "button";
    older.disabled = view.olderBusy;
    older.dataset.focusKey = "audit-older";
    older.addEventListener("click", async () => {
      view.olderBusy = true;
      view.olderMessage = null;
      renderAudit();
      const result = await loadOlderLog();
      view.olderBusy = false;
      view.olderMessage = result.ok ? null : result.message;
      if (result.ok) view.shown += PAGE;
      renderAudit();
    });
    nodes.push(older);
  } else if (model.hasOlder && model.capped)
    nodes.push(
      el(
        "p",
        `The newest ${KEEP.toLocaleString("en-US")} commands are loaded. Older ones are not loaded; open one by its number (#/audit?seq=N) to read it alone.`,
        "note",
      ),
    );
  if (view.olderMessage) {
    const failed = el("p", view.olderMessage, "note");
    failed.setAttribute("role", "alert");
    nodes.push(failed);
  }
  return nodes;
}

export function renderAudit() {
  const host = $("audit-list");
  const { status, data: model, error, loadedAt } = logResource.state;
  const params = store.route.params;
  syncClear("audit");
  $("audit-follow").checked = view.follow;
  if (!model) {
    setText($("audit-count"), "");
    setText($("audit-note"), "");
    const waitingKey = JSON.stringify(["none", status, error?.message ?? null]);
    if (waitingKey !== view.listKey) {
      view.listKey = waitingKey;
      host.replaceChildren(
        status === "error"
          ? errorPanel("the control log", error, retry)
          : loadingNote("Reading the control log…"),
      );
    }
    detailPane(null);
    return;
  }
  fillSelect(
    $("audit-issuer"),
    "All issuers",
    distinct(model.entries, "issuer"),
  );
  fillSelect($("audit-lane"), "All agents", laneChoices(model.entries));
  for (const [id, key] of [
    ["audit-outcome", "outcome"],
    ["audit-issuer", "issuer"],
    ["audit-lane", "lane"],
  ])
    if ($(id).value !== (params[key] ?? "")) $(id).value = params[key] ?? "";
  const key = JSON.stringify([params.outcome, params.issuer, params.lane]);
  if (key !== view.filterKey) {
    view.filterKey = key;
    view.shown = PAGE;
  }
  const visibleEntries =
    view.frozenAt === null
      ? model.entries
      : model.entries.filter((entry) => entry.seq <= view.frozenAt);
  const newer = model.entries.length - visibleEntries.length;
  const filtered = filterEntries(visibleEntries, params);
  const page = filtered.slice(0, view.shown);
  setText(
    $("audit-count"),
    `${filtered.length} of ${visibleEntries.length} ${model.hasOlder ? "loaded" : "retained"} commands`,
  );
  setText($("audit-note"), retentionNote(model) ?? "");
  // The table is rebuilt only when something it shows changed: a poll that
  // brought nothing new must not detach the row under the pointer or focus.
  const listKey = JSON.stringify([
    visibleEntries.map((entry) => [entry.seq, entry.id, entry.outcome]),
    newer,
    view.shown,
    params,
    model.available,
    model.missing,
    [model.hasOlder, model.capped, view.olderBusy, view.olderMessage],
    status === "error" ? [error?.message, loadedAt] : null,
  ]);
  if (listKey === view.listKey && host.firstElementChild) {
    detailPane(model);
    return;
  }
  view.listKey = listKey;
  const nodes = [];
  if (status === "error") nodes.push(staleNote(error, loadedAt, retry));
  if (newer > 0) {
    const bar = el("div", undefined, "banner banner-inline");
    bar.setAttribute("role", "status");
    const button = el(
      "button",
      `Show ${newer} newer ${newer === 1 ? "command" : "commands"}`,
      "text-button",
    );
    button.type = "button";
    button.dataset.focusKey = "audit-newer";
    button.addEventListener("click", () => {
      setFollow(true);
      $("audit-follow").checked = true;
      renderAudit();
    });
    bar.append(
      el("span", "New commands were recorded while following was off."),
      button,
    );
    nodes.push(bar);
  }
  if (model.missing)
    nodes.push(
      emptyState(
        "No commands yet.",
        "The supervisor has not run in this project. Its answers to pause, resume, retry and other commands appear here.",
      ),
    );
  else if (model.available === false)
    nodes.push(
      emptyState(
        "The control log is unavailable.",
        "The supervisor state could not be read, so no commands can be listed.",
      ),
    );
  else if (!visibleEntries.length)
    nodes.push(
      emptyState(
        "No operator commands have been recorded.",
        "Pause, resume, retry, nudge, cancel and stop commands appear here once the supervisor records their outcome.",
      ),
    );
  else if (!filtered.length) {
    const empty = emptyState("No commands match these filters.");
    empty.append(clearButton("audit"));
    nodes.push(empty, ...olderNodes(model, 0));
  } else {
    nodes.push(summaryLine({ entries: visibleEntries }));
    nodes.push(
      dataTable({
        label: "Control log",
        columns: [
          "No.",
          "Time",
          "Issued by",
          "Command",
          "Target",
          "Outcome",
          "Reason",
        ],
        rows: page.map(entryRow),
        className: "audit-table",
      }),
    );
    nodes.push(...olderNodes(model, filtered.length - page.length));
  }
  host.replaceChildren(...nodes);
  detailPane(model);
}

export function openAudit() {
  recheckDecision();
  logResource.load({ force: true });
}
