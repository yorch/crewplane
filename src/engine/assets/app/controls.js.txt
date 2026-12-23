// Operator controls. This layer exists only when the server reports controls
// enabled (GET /api/controls) AND the page holds the controls token from the
// printed controls URL; otherwise nothing here renders and nothing is sent.
// Every button opens a confirmation dialog, posts to POST /api/control and then
// shows the single outcome the supervisor records in the control log. All text
// is set with textContent; the server stays the authority.

import { resolveCommand } from "./answer-core.js";
import { controlFetch, hasControlsToken, refresh } from "./api.js";
import {
  changedSince,
  errorText,
  explainOutcome,
  formProblem,
  newRequestId,
  noteCount,
  pinsRevision,
  plan,
  requestBody,
  supervisorWarning,
} from "./controls-core.js";
import {
  decisionConsequence,
  decisionFor,
  decisionNote,
  decisionSettled,
  decisionTitle,
  pendingDecisions,
  requestBlock,
} from "./decisions.js";
import { anyDialogOpen, trapTab } from "./dialog-kit.js";
import { el, section } from "./dom.js";
import { taskLink, taskTitle } from "./links.js";
import { readJson } from "./resource.js";
import { $, hooks, store } from "./store.js";
import { date } from "./time.js";
import { commandLine } from "./view-parts.js";

const view = { enabled: false, data: null, signature: "", loading: false };
let checked = false;
// A forced read asked for while one was on its way: that one may have been
// sent without the token just adopted, so its answer does not settle anything.
let again = false;
let currentRun = null;

/** When an agent at its hourly run limit may start again, or null. */
function limitedUntil(lane) {
  const at = store.data?.headless?.lanes?.find((l) => l.lane === lane)
    ?.scheduling?.nextEligibleAt;
  return at && Date.parse(at) > Date.now() ? date(at) : null;
}

/** Controls exist only with server support and the controls token. */
export const controlsActive = () => view.enabled && hasControlsToken();

const laneEntry = (lane) => view.data?.lanes?.find((l) => l.lane === lane);
const taskEntry = (lane, task, runId) =>
  laneEntry(lane)?.tasks.find((t) =>
    runId ? t.runId === runId : (t.task ?? null) === (task ?? null),
  );
function context(lane, task, runId) {
  const l = laneEntry(lane);
  if (!l) return null;
  const t = task !== undefined || runId ? taskEntry(lane, task, runId) : null;
  return {
    lane,
    rev: l.rev,
    ...(t?.task ? { task: t.task } : {}),
    ...(t?.runId ? { runId: t.runId } : {}),
    ...(t?.sessionId ? { sessionId: t.sessionId } : {}),
    ...(t?.pauseId ? { pauseId: t.pauseId } : {}),
    ...(t?.advisory ? { advisory: true } : {}),
    ...(t?.pauseId && decisionFor(lane, t)?.outdated ? { outdated: true } : {}),
  };
}

/** Per-snapshot refresh; a server without controls is asked only once. */
export const refreshControls = () => loadControls(false);
export async function loadControls(force = false) {
  if (view.loading) {
    again ||= force;
    return;
  }
  if (checked && !view.enabled && !force) return;
  view.loading = true;
  try {
    const next = await readJson("/api/controls");
    checked = true;
    view.enabled = next?.enabled === true && Array.isArray(next.lanes);
    view.data = view.enabled ? next : null;
  } catch {
    // Keep the previous capability; the server decides on every request.
    return;
  } finally {
    view.loading = false;
    if (again) {
      again = false;
      loadControls(true);
    }
  }
  const signature = JSON.stringify(view.data);
  const changed = signature !== view.signature;
  view.signature = signature;
  paintFoot();
  // The live region must exist, empty, before the first outcome is written to
  // it: one inserted together with its text may not be announced.
  if (controlsActive()) feedbackHost();
  // Also when only the board changed: it can close an open decision.
  checkOpenDialog?.();
  if (changed) {
    hooks.render();
    syncRunActions();
  }
}

function paintFoot() {
  const foot = document.querySelector(".sidebar-foot");
  if (!foot) return;
  foot.textContent = !view.enabled
    ? "Read-only · local only"
    : hasControlsToken()
      ? "Operator controls on · local only"
      : "Read-only here · open the controls URL for controls";
}

const button = (label, key, handler, className) => {
  const node = el(
    "button",
    label,
    `control-button${className ? ` ${className}` : ""}`,
  );
  node.type = "button";
  node.dataset.focusKey = `control:${key}`;
  node.addEventListener("click", handler);
  return node;
};
const open = (kind, lane, task, runId, key) => {
  const ctx = context(lane, task, runId);
  if (!ctx) return;
  openDialog(
    plan(kind, ctx),
    `control:${key}`,
    kind.startsWith("resolve-") ? decisionFor(lane, ctx) : undefined,
  );
};

/** Contextual controls for one agent, inside its detail pane. */
export function laneControls(lane) {
  if (!controlsActive()) return null;
  const entry = laneEntry(lane);
  if (!entry) return null;
  const actions = el("div", undefined, "control-actions");
  const add = (text, kind, task, runId, className) =>
    actions.append(
      button(
        text,
        `${kind}:${lane}:${task ?? ""}:${runId ?? ""}`,
        () =>
          open(
            kind,
            lane,
            task,
            runId,
            `${kind}:${lane}:${task ?? ""}:${runId ?? ""}`,
          ),
        className,
      ),
    );
  for (const [verb, text] of [
    ["pause", "Pause"],
    ["resume", "Resume"],
    ["retry", "Retry"],
    ["nudge", "Nudge"],
  ])
    if (entry.verbs.includes(verb)) add(text, verb, undefined);
  const list = el("ul", undefined, "control-tasks");
  if (actions.children.length) {
    const row = el("li", undefined, "control-row");
    row.append(el("span", "Whole agent", "control-task"), actions);
    list.append(row);
  }
  // Nobody waits for the answer to a decision whose task is gone.
  const rows = entry.tasks
    .map((t) =>
      decisionSettled(decisionFor(lane, t))
        ? { ...t, verbs: t.verbs.filter((verb) => verb !== "resolve") }
        : t,
    )
    .filter((t) => t.verbs.length);
  if (rows.length) {
    for (const t of rows) {
      const row = el("li", undefined, "control-row");
      row.append(
        el(
          "span",
          `${t.task ?? "Coordination"} · ${t.status}${t.pauseKind ? ` (${t.pauseKind})` : ""}`,
          "control-task",
        ),
      );
      const buttons = el("span", undefined, "control-actions");
      const addTask = (text, kind, className) =>
        buttons.append(
          button(
            text,
            `${kind}:${lane}:${t.task ?? ""}:${t.runId ?? ""}`,
            () =>
              open(
                kind,
                lane,
                t.task,
                t.runId,
                `${kind}:${lane}:${t.task ?? ""}:${t.runId ?? ""}`,
              ),
            className,
          ),
        );
      if (t.verbs.includes("resolve")) {
        for (const kind of ["resolve-approve", "resolve-deny"])
          addTask(
            plan(kind, context(lane, t.task, t.runId)).verb,
            kind,
            kind === "resolve-approve" ? "primary" : undefined,
          );
      }
      if (t.verbs.includes("retry-new-session"))
        addTask("Retry with new session", "retry-new-session");
      if (t.verbs.includes("retry-confirm-cleanup"))
        addTask("Confirm cleanup and retry", "retry-confirm-cleanup");
      if (t.verbs.includes("cancel")) addTask("Cancel run", "cancel", "danger");
      row.append(buttons);
      list.append(row);
    }
  }
  const nodes = [
    list.children.length
      ? list
      : el("p", "No controls apply to this agent right now.", "note"),
  ];
  nodes.push(
    el(
      "p",
      "Each control asks you to confirm, then shows the recorded outcome. It can still be refused.",
      "note",
    ),
  );
  return section("Operator controls", ...nodes);
}

/** What the decision block lists: [agent, control entry or decision]. */
export const shownDecisions = () =>
  controlsActive()
    ? view.data.lanes.flatMap((lane) =>
        lane.tasks
          .filter(
            (t) =>
              t.verbs.includes("resolve") &&
              !decisionSettled(decisionFor(lane.lane, t)),
          )
          .map((t) => [lane.lane, t]),
      )
    : pendingDecisions().map((d) => [d.lane, d]);

/**
 * Decisions waiting for the operator (Overview attention and Messages). A page
 * without controls shows what was asked and where to answer, but no buttons.
 */
export function decisionBlock(headingTag = "h3") {
  const active = controlsActive();
  const rows = shownDecisions();
  if (!rows.length) return null;
  const box = el("div", undefined, "decision-block");
  box.append(el(headingTag, "Decisions waiting for you"));
  const list = el("ul", undefined, "decision-list");
  for (const [lane, t] of rows) {
    const row = el("li", undefined, "decision");
    const decision = decisionFor(lane, t) ?? t;
    const task = store.data?.tasks.find((card) => card.id === t.task);
    row.append(el("p", decisionTitle(lane, decision), "decision-title"));
    if (task) row.append(taskLink(task.id, "decision-task", taskTitle(task)));
    row.append(requestBlock(lane, decisionFor(lane, t)));
    const about = decisionNote(lane, decision);
    if (about) row.append(el("p", about, "note"));
    if (active) {
      const buttons = el("span", undefined, "control-actions");
      for (const kind of ["resolve-approve", "resolve-deny"]) {
        const text = plan(kind, context(lane, t.task, t.runId)).verb;
        const key = `${kind}:${lane}:${t.task ?? ""}:${t.runId ?? ""}:block`;
        const node = button(
          text,
          key,
          () => open(kind, lane, t.task, t.runId, key),
          kind === "resolve-approve" ? "primary" : undefined,
        );
        // The row above names both; out of its context the button must too.
        node.setAttribute(
          "aria-label",
          `${text} (${t.task ?? "coordination"}) for ${lane}`,
        );
        buttons.append(node);
      }
      row.append(buttons, el("p", decisionConsequence(lane, decision), "note"));
    } else {
      const command = resolveCommand(lane, t);
      if (command) row.append(commandLine(command, "the approval command"));
    }
    list.append(row);
  }
  box.append(list);
  if (!active)
    box.append(
      el(
        "p",
        "This page is read-only. Run the command in the project's terminal with your own note (use --deny true instead of --approve true to refuse, or to have a review run again), or answer from the controls URL that crewplane dashboard --controls true prints.",
        "note",
      ),
    );
  return box;
}

/** Stop control for the System view. */
export function supervisorControls() {
  if (!controlsActive() || view.data.stopAvailable !== true) return null;
  const box = el("div", undefined, "control-actions");
  box.append(
    button(
      "Stop supervisor",
      "stop:supervisor",
      () => {
        openDialog(plan("stop", {}), "control:stop:supervisor");
      },
      "danger",
    ),
  );
  return box;
}

// The Runs view keeps its own script; it announces the selected run here.
function syncRunActions() {
  const host = $("run-actions");
  if (!host) return;
  const focused = host.contains(document.activeElement);
  drawRunActions(host);
  // The button goes once its run has ended; the timeline is what remains.
  if (focused)
    (host.querySelector("button") ?? $("timeline-heading"))?.focus({
      preventScroll: true,
    });
}
function drawRunActions(host) {
  host.replaceChildren();
  if (!controlsActive() || !currentRun) return;
  const t = taskEntry(currentRun.lane, undefined, currentRun.runId);
  if (!t?.verbs.includes("cancel")) return;
  host.append(
    button(
      "Cancel run",
      `cancel:${currentRun.lane}:run`,
      () =>
        open(
          "cancel",
          currentRun.lane,
          undefined,
          currentRun.runId,
          `cancel:${currentRun.lane}:run`,
        ),
      "danger",
    ),
  );
}
window.addEventListener("crewplane-run-selected", (event) => {
  currentRun = event.detail;
  syncRunActions();
});

// ---- Confirmation dialog ---------------------------------------------------
let dialog = null;
let returnKey = null;
let returnTo = null;
/** What the open dialog still has to do when it closes. */
let onClosed = null;
/** Says in the open dialog that its target changed; set while one is open. */
let checkOpenDialog = null;
/** Identifies the dialog now shown; a late answer to an earlier one must not touch it. */
let shown = null;
// Notes typed but not sent, per action and target, so closing a dialog by
// mistake loses nothing. Kept in memory only, and dropped once queued.
const drafts = new Map();
const draftKey = ({ kind, context: { rev, ...target } }) =>
  JSON.stringify([kind, target]);

function ensureDialog() {
  if (dialog) return dialog;
  dialog = el("dialog", undefined, "control-dialog");
  dialog.id = "control-dialog";
  dialog.setAttribute("aria-labelledby", "control-title");
  dialog.addEventListener("close", () => {
    // Reopened before this event ran: it now belongs to the newer dialog.
    if (dialog.open) return;
    onClosed?.();
    onClosed = null;
    checkOpenDialog = null;
    // The trigger may have been rebuilt by a snapshot; find it again by key.
    const target =
      (returnTo?.isConnected ? returnTo : null) ??
      (returnKey
        ? document.querySelector(`[data-focus-key="${CSS.escape(returnKey)}"]`)
        : null) ??
      // Cancel run is gone when the run ended before the dialog closed.
      (returnKey?.endsWith(":run") ? $("timeline-heading") : null) ??
      $("view-title");
    target?.focus({ preventScroll: true });
    returnTo = null;
  });
  dialog.addEventListener("keydown", (event) => trapTab(event, dialog));
  document.body.append(dialog);
  return dialog;
}

/** The worktree of the task's last run, when the snapshot shows that run. */
const worktreeOf = ({ lane, task }) =>
  store.data?.headless?.lanes?.find((l) => l.lane === lane && l.task === task)
    ?.worktree;
const factRows = ({ kind, context: c }) =>
  [
    ["Agent", c.lane],
    ["Task", c.task],
    ["Run", c.runId],
    ["Session", c.sessionId],
    [
      "Agent revision pinned",
      pinsRevision(kind) && c.rev !== undefined ? String(c.rev) : null,
    ],
    ["Worktree", kind === "retry-confirm-cleanup" ? worktreeOf(c) : null],
  ].filter(([, value]) => value);

function openDialog(p, key, decision) {
  const d = ensureDialog();
  if (d.open) return;
  returnKey = key;
  returnTo = document.activeElement;
  const token = {};
  shown = token;
  const showing = () => d.open && shown === token;
  // One id per dialog open: every submit from this dialog, including a retry
  // after a network failure, carries it, so the server queues it at most once.
  const requestId = newRequestId();
  const title = el("h2", p.title);
  title.id = "control-title";
  const effect = el("p", p.effect);
  effect.id = "control-effect";
  const facts = el("dl", undefined, "control-facts");
  for (const [term, value] of factRows(p))
    facts.append(el("dt", term), el("dd", value));
  const changed = el("p", undefined, "agent-callout control-warning");
  changed.setAttribute("role", "status");
  changed.hidden = true;
  const nodes = [title, changed];
  const described = ["control-effect"];
  if (p.kind.startsWith("resolve-")) {
    nodes.push(
      requestBlock(p.context.lane, decision, {
        id: "control-request",
        onLeave: () => d.close(),
      }),
    );
    described.unshift("control-request");
  }
  nodes.push(effect);
  const warning =
    supervisorWarning(p.kind, store.data?.headless?.state) ??
    (p.kind === "nudge" &&
    store.data?.headless?.lanes?.find((l) => l.lane === p.context.lane)
      ?.enabled === false
      ? "This agent is disabled in the configuration. The note waits, unread, until the agent is enabled."
      : null);
  if (warning) {
    const node = el("p", warning, "agent-callout control-warning");
    node.id = "control-warning";
    nodes.push(node);
    described.push(node.id);
  }
  d.setAttribute("aria-describedby", described.join(" "));
  if (facts.children.length) nodes.push(facts);
  if (p.kind === "retry-confirm-cleanup")
    nodes.push(
      el(
        "p",
        "To check, run this in the project's terminal. On Linux it names processes this run started that are still alive, with their process IDs; on macOS it cannot find them, so look for them yourself with ps. Then look at the worktree with git status.",
        "note",
      ),
      commandLine("crewplane status", "the status command"),
    );
  let note = null;
  let ack = null;
  let typed = null;
  if (p.noteAllowed) {
    const wrap = el("div", undefined, "control-field");
    const lab = el(
      "label",
      p.noteRequired ? "Note (required)" : "Note (optional)",
    );
    lab.htmlFor = "control-note";
    note = el("textarea");
    note.id = "control-note";
    note.rows = 4;
    // No maxLength: a browser cuts a longer paste without a word, and the agent
    // would act on half a note. The count says so and the note is not sent.
    note.value = drafts.get(draftKey(p)) ?? "";
    const count = el("p", undefined, "field-help control-note-count");
    count.id = "control-note-count";
    const showCount = () => {
      const { over, text } = noteCount(note.value);
      count.textContent = text;
      count.classList.toggle("is-over", over);
      // Announced only once it matters, not at every keystroke.
      count.setAttribute("aria-live", over ? "polite" : "off");
      if (over) note.setAttribute("aria-invalid", "true");
      else note.removeAttribute("aria-invalid");
    };
    note.addEventListener("input", () => {
      drafts.set(draftKey(p), note.value);
      showCount();
    });
    showCount();
    note.setAttribute(
      "aria-describedby",
      "control-note-help control-note-count control-error",
    );
    const help = el("p", p.noteHelp, "field-help");
    help.id = "control-note-help";
    wrap.append(lab, note, count, help);
    nodes.push(wrap);
  }
  if (p.ack) {
    const wrap = el("label", undefined, "control-check");
    ack = el("input");
    ack.type = "checkbox";
    ack.id = "control-ack";
    wrap.append(ack, el("span", p.ack));
    nodes.push(wrap);
  }
  if (p.confirmWord) {
    const wrap = el("div", undefined, "control-field");
    const lab = el("label", `Type ${p.confirmWord} to confirm`);
    lab.htmlFor = "control-typed";
    typed = el("input");
    typed.id = "control-typed";
    typed.type = "text";
    typed.autocomplete = "off";
    // Phone keyboards capitalise and correct what is typed here.
    typed.autocapitalize = "none";
    typed.setAttribute("autocorrect", "off");
    typed.spellcheck = false;
    typed.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      submit();
    });
    wrap.append(lab, typed);
    nodes.push(wrap);
  }
  const error = el("p", undefined, "control-error");
  error.id = "control-error";
  error.setAttribute("role", "alert");
  error.hidden = true;
  const cancel = el("button", "Keep as is", "control-button");
  cancel.type = "button";
  const confirm = el(
    "button",
    p.verb,
    `control-button ${p.destructive ? "danger" : "primary"}`,
  );
  confirm.type = "button";
  const buttons = el("div", undefined, "control-dialog-actions");
  buttons.append(cancel, confirm);
  const sending = el(
    "p",
    "Sending. Closing this does not take the request back; its result appears in the corner of the page.",
    "note",
  );
  sending.hidden = true;
  nodes.push(sending, error, buttons);
  d.replaceChildren(...nodes);
  const fail = (text, field) => {
    error.textContent = text;
    error.hidden = false;
    field?.setAttribute("aria-invalid", "true");
    field?.focus();
  };
  // The complaint is about what was there before.
  for (const field of [note, ack, typed])
    field?.addEventListener("input", () => {
      error.hidden = true;
      if (field !== note) field.removeAttribute("aria-invalid");
    });
  // "sending" while the request is in flight, "unknown" when its answer was
  // lost. Closing the dialog in either state hands the result to the feedback
  // area, so no outcome is ever dropped.
  let phase = "idle";
  let item = null;
  const moveToFeedback = () => {
    item ??= addItem(p);
    return item;
  };
  onClosed = () => {
    if (phase === "sending")
      moveToFeedback().say(
        `Sending: ${subject(p)}. Waiting for the dashboard…`,
      );
    else if (phase === "unknown") track(p, { id: requestId }, moveToFeedback());
  };
  checkOpenDialog = () => {
    if (!showing() || phase !== "idle") return;
    const { lane, task, runId } = p.context;
    const ended =
      p.kind === "cancel" &&
      !taskEntry(lane, task, runId)?.verbs.includes("cancel");
    const text = changedSince(
      p,
      ended ? null : context(lane, task, runId),
      decisionSettled(decisionFor(lane, p.context)),
    );
    changed.hidden = !text;
    changed.textContent = text ?? "";
  };
  const queued = (answer) => {
    phase = "done";
    const text = drafts.get(draftKey(p));
    drafts.delete(draftKey(p));
    if (showing()) d.close();
    track(p, answer, moveToFeedback(), text);
  };
  const refused = (text) => {
    phase = "idle";
    if (showing()) fail(text, null);
    else moveToFeedback().say(`Not queued: ${subject(p)}. ${text}`, "refused");
  };
  const lost = async () => {
    // The request may have reached the server before the connection failed.
    // Look for the id in the control log before allowing another attempt.
    if (showing()) {
      error.textContent =
        "The request may not have been queued. Checking the control log…";
      error.hidden = false;
      const recorded = await recordedEntry(requestId);
      if (recorded) return queued({ id: requestId });
    }
    phase = showing() ? "unknown" : "done";
    if (showing())
      fail(
        "The request may not have been queued: the dashboard did not answer, and the supervisor has not recorded it. Try again; the retry reuses this request's id, so it cannot be queued twice.",
        null,
      );
    else track(p, { id: requestId }, moveToFeedback());
  };
  cancel.addEventListener("click", () => d.close());
  confirm.addEventListener("click", () => submit());
  async function submit() {
    if (phase === "sending") return;
    const form = {
      note: note?.value ?? "",
      ack: ack?.checked === true,
      typed: typed?.value ?? "",
    };
    const problem = formProblem(p, form);
    for (const field of [note, ack, typed])
      field?.removeAttribute("aria-invalid");
    if (problem) {
      const field =
        note &&
        ((p.noteRequired && !form.note.trim()) || noteCount(form.note).over)
          ? note
          : p.ack && !form.ack
            ? ack
            : typed;
      return fail(problem, field ?? note);
    }
    phase = "sending";
    error.hidden = true;
    confirm.disabled = true;
    confirm.setAttribute("aria-busy", "true");
    // Closing cannot take the request back, so the button must not claim it does.
    cancel.textContent = "Close";
    sending.hidden = false;
    let response = null;
    let answer = null;
    try {
      response = await controlFetch(requestBody(p, form, requestId));
      answer = await response.json();
    } catch {
      // No response at all is handled below; a non-JSON body of a refusal is
      // described by its status alone.
    }
    if (!response) await lost();
    else if (response.ok) queued(answer ?? { id: requestId });
    else refused(errorText(response.status, answer));
    confirm.disabled = false;
    confirm.removeAttribute("aria-busy");
    cancel.textContent = phase === "unknown" ? "Close" : "Keep as is";
    sending.hidden = true;
    // Disabling the button that had focus dropped it.
    if (showing() && document.activeElement === document.body) confirm.focus();
  }
  d.dataset.openedAt = window.location.hash;
  d.showModal();
  (note ?? ack ?? typed ?? cancel).focus();
  // On a small screen that field lies below what the operator is about to
  // confirm, and focusing it scrolled the request away: start at the top.
  if (d.scrollTop > 0) {
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
    d.scrollTop = 0;
  }
}

/** The control-log entry for a request id, or null when none is recorded (or unreadable). */
async function recordedEntry(id) {
  try {
    const log = await readJson("/api/control-log?limit=200", {
      signal: AbortSignal.timeout(8000),
    });
    return log.entries.find((e) => e.id === id) ?? null;
  } catch {
    return null;
  }
}

// ---- Queued -> recorded outcome ----------------------------------------------
function feedbackHost() {
  let host = $("control-feedback");
  if (host) return host;
  host = el("div", undefined, "control-feedback");
  host.id = "control-feedback";
  host.setAttribute("role", "status");
  host.setAttribute("aria-live", "polite");
  // Announce the item that changed, not every item still listed.
  host.setAttribute("aria-atomic", "false");
  document.body.append(host);
  return host;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const subject = (p) =>
  [p.verb, p.context.lane, p.context.task].filter(Boolean).join(" · ");

const MAX_ITEMS = 4;
const SETTLED_MS = 10000;
// A recorded refusal is also in the control log and on the Overview, so it need
// not cover the page until somebody dismisses it.
const REFUSED_MS = 60000;
const isSettled = (node) => ["applied", "noop"].includes(node.dataset.outcome);

/** One line in the feedback area, kept until its outcome is known. */
function addItem(p) {
  const host = feedbackHost();
  const node = el("div", undefined, "control-item");
  const text = el("span", undefined, "control-item-text");
  const dismiss = el("button", "Dismiss", "control-button");
  dismiss.type = "button";
  dismiss.setAttribute("aria-label", `Dismiss: ${subject(p)}`);
  dismiss.addEventListener("click", () => {
    const next = node.nextElementSibling ?? node.previousElementSibling;
    node.remove();
    (next?.querySelector("button") ?? $("view-title"))?.focus({
      preventScroll: true,
    });
  });
  node.append(text, dismiss);
  host.append(node);
  // Only what was applied may make room: it is in the control log, while a
  // refusal or a pending command may be recorded nowhere else.
  while (host.children.length > MAX_ITEMS) {
    const oldest = [...host.children].find(isSettled);
    if (!oldest) break;
    oldest.remove();
  }
  return {
    node,
    say(message, outcome, recorded = false) {
      text.textContent = message;
      if (!outcome) return;
      node.dataset.outcome = outcome;
      if (isSettled(node)) expire(node, SETTLED_MS);
      else if (recorded) expire(node, REFUSED_MS);
    },
  };
}
/** Clears a settled item after a while, but never one that is being read. */
function expire(node, after) {
  setTimeout(() => {
    if (!node.isConnected) return;
    if (
      document.hidden ||
      anyDialogOpen() ||
      node.matches(":hover, :focus-within")
    )
      expire(node, after);
    else node.remove();
  }, after);
}

/** Entries after `after`, or null when the log cannot be read. */
async function logAfter(after) {
  try {
    return await readJson(`/api/control-log?after=${after}&limit=200`, {
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return null;
  }
}
/**
 * Follows a request to its recorded outcome. Without an `afterSeq` the answer
 * was lost, so whether the command was queued at all is not known either.
 */
async function track(p, answer, item, text) {
  // A note that was not applied is offered again, unless a newer one is there.
  const keepNote = () => {
    if (text && !drafts.has(draftKey(p))) drafts.set(draftKey(p), text);
  };
  const id = answer.id;
  const known = Number.isSafeInteger(answer.afterSeq);
  const waiting = known
    ? `Queued: ${subject(p)}. Waiting for the supervisor to record the outcome…`
    : `${subject(p)} — the dashboard did not confirm this command. Checking whether the supervisor recorded it…`;
  item.say(answer.warning ? `${waiting} ${answer.warning}` : waiting);
  const deadline = Date.now() + 30000;
  let after = answer.afterSeq;
  while (Date.now() < deadline && item.node.isConnected) {
    await sleep(600);
    let entry = known ? null : await recordedEntry(id);
    for (let page = 0; known && !entry && page < 3; page++) {
      const log = await logAfter(after);
      if (!log) break;
      entry = log.entries.find((e) => e.id === id);
      if (!log.hasMore) break;
      after = log.nextAfter ?? after;
    }
    if (entry) {
      // Delivered after all: offering the same note again would queue a copy.
      if (["applied", "noop"].includes(entry.outcome))
        drafts.delete(draftKey(p));
      else keepNote();
      item.say(
        `${subject(p)} — ${explainOutcome(entry, limitedUntil(p.context?.lane))}`,
        entry.outcome,
        true,
      );
      loadControls(true);
      refresh();
      return;
    }
  }
  keepNote();
  item.say(
    known
      ? `${subject(p)} — still queued after 30 seconds. The supervisor may not be running; if it is started later this command is refused as out of date.`
      : `${subject(p)} — no outcome was recorded within 30 seconds. The command may never have been queued. Check the agent and the control log before you try again.`,
  );
}

/** Wire once from the dashboard entry point. */
export function startControls() {
  window.addEventListener("crewplane-controls-token", () => loadControls(true));
  return loadControls(true);
}
