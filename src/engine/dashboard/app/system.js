import { healthBadge } from "./badges.js";
import { COMMANDS, supervisorIdle, unsupervisedText } from "./config-core.js";
import { supervisorControls } from "./controls.js";
import { el, fields, link } from "./dom.js";
import { formatCount } from "./format.js";
import { instanceHoldNotice } from "./hold-notice.js";
import { watchdogMessage } from "./labels.js";
import { agentLink } from "./links.js";
import { hrefFor } from "./route.js";
import { $, store } from "./store.js";
import { date, heartbeatNode, timeEl } from "./time.js";
import { commandList } from "./view-parts.js";

/** Live regions: rewriting one with the same state would announce it again. */
function showHealth(id, state) {
  const node = $(id);
  if (node.dataset.state === state) return;
  node.dataset.state = state;
  node.replaceChildren(healthBadge(state));
}
const sentence = (text) =>
  text ? `${text[0].toUpperCase()}${text.slice(1)}`.replaceAll("-", " ") : null;
/**
 * The notes are Markdown source and stay so. Only what suffers in running text
 * is set apart: headings in bold, without their number signs, and tables and
 * code in the fixed-width face that keeps their columns.
 */
function noteBlocks(text) {
  const blocks = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    const fence = /^\s*(```|~~~)/.test(line);
    const kind =
      fenced || fence || /^(\s*\||\t| {4})/.test(line)
        ? "notes-code"
        : /^#{1,6} /.test(line)
          ? "notes-heading"
          : "notes-text";
    if (fence) fenced = !fenced;
    const last = blocks.at(-1);
    if (last?.kind === kind) last.lines.push(line);
    else blocks.push({ kind, lines: [line] });
  }
  return blocks
    .map(({ kind, lines }) => [
      kind,
      kind === "notes-heading"
        ? lines.map((line) => line.replace(/^#+ /, "")).join("\n")
        : lines.join("\n").replace(/^(\s*\n)+|\s+$/g, ""),
    ])
    .filter(([, content]) => content)
    .map(([kind, content]) => el("div", content, kind));
}
function reloadText(reload) {
  const node = el(
    "span",
    `${reload.outcome}${reload.errorCode ? ` (${reload.errorCode})` : ""} at `,
  );
  node.append(
    heartbeatNode(el("span", date(reload.evaluatedAt)), "reloadEvaluatedAt"),
  );
  return node;
}
export function renderSystem() {
  const headless = store.data.headless;
  const left = unsupervisedText(headless);
  showHealth("headless-status", headless?.state ?? "not-started");
  const reload = headless?.configReload;
  const rows = headless?.checkedAt
    ? [
        ["Last check", heartbeatNode(timeEl(headless.checkedAt), "checkedAt")],
        [
          "Held agents",
          headless.instanceHeld
            ? "All agents (instance hold)"
            : (headless.held ?? []).join(", "),
          "None",
        ],
        [
          "Configuration file",
          headless.diskConfigAvailable ? "Readable" : "Unavailable",
        ],
        ["Loaded configuration", sentence(headless.configState), "Unknown"],
        ["Last reload", reload ? reloadText(reload) : null, "Not reported"],
      ]
    : [];
  const attention = headless?.attention;
  if (attention)
    rows.push(
      ["Messages to handle", attention.backlog, "Unknown"],
      [
        "Oldest unhandled",
        attention.oldestUnhandledAt
          ? timeEl(attention.oldestUnhandledAt)
          : null,
        "None",
      ],
      [
        "Planning started",
        attention.planningSince ? timeEl(attention.planningSince) : null,
        "Not planning",
      ],
    );
  if (supervisorIdle(headless?.state) && headless?.intentionalStop?.at)
    rows.push(["Last clean stop", timeEl(headless.intentionalStop.at)]);
  // What has to be done comes before the facts it follows from.
  $("headless-note").replaceChildren(
    ...(headless?.checkedAt
      ? []
      : [
          el(
            "p",
            headless?.state === "unavailable"
              ? "The supervisor state cannot be read, so holds, pauses and past runs are unknown."
              : "The supervisor has not run in this project yet.",
          ),
        ]),
    ...(left
      ? [
          el("p", `${left.title}: ${left.who}. ${left.note}`, "watch-alert"),
          commandList(
            left.verified
              ? [COMMANDS.endRuns, COMMANDS.start]
              : [COMMANDS.status, COMMANDS.endRuns],
            "system",
          ),
        ]
      : []),
    ...(!left && headless?.state === "unavailable"
      ? [commandList([COMMANDS.recover], "system")]
      : []),
    ...(!left && supervisorIdle(headless?.state)
      ? [
          el("p", "No agent starts work until the supervisor runs."),
          commandList([COMMANDS.start], "system"),
        ]
      : []),
    ...(!left && headless?.state === "stale"
      ? [
          el(
            "p",
            "The supervisor has stopped reporting. If it is no longer running, start it again: that is refused while another one still runs.",
          ),
          commandList([COMMANDS.status, COMMANDS.start], "system"),
        ]
      : []),
    ...(rows.length ? [fields(rows)] : []),
  );
  const budgets = headless?.budgets;
  $("headless-budgets").replaceChildren(
    budgets
      ? fields([
          ["Limits", sentence(headless.budgetsSource), "Unknown source"],
          ["Concurrent agents", formatCount(budgets.maxParallel)],
          ["Minutes per run", formatCount(budgets.maxRunMinutes)],
          ["Runs per agent per hour", formatCount(budgets.maxRunsPerHour)],
          [
            "Check interval",
            formatCount(budgets.intervalSeconds) === null
              ? null
              : `${formatCount(budgets.intervalSeconds)}s`,
          ],
        ])
      : el("p", "Supervisor budgets unavailable", "note"),
  );
  const stop = supervisorControls();
  $("headless-actions").replaceChildren(...(stop ? [stop] : []));
  const notice = instanceHoldNotice(headless);
  if (notice) $("headless-note").prepend(notice);
  const monitor = store.data.monitor;
  const watchdog = store.data.watchdog;
  showHealth("monitor-status", monitor?.state ?? "not-started");
  $("monitor-note").replaceChildren(
    ...(monitor?.checkedAt
      ? [
          ...(monitor.error ? [el("p", monitor.error, "text-warning")] : []),
          ...(["stopped", "stale"].includes(monitor.state)
            ? [commandList([COMMANDS.monitor], "system")]
            : []),
          fields([["Last check", timeEl(monitor.checkedAt)]]),
        ]
      : [
          el("p", "It has not run here. This page reads the board without it."),
          commandList([COMMANDS.monitor], "system"),
        ]),
  );
  const alertNode = (text) => el("p", text, "watch-alert");
  $("monitor-alerts").replaceChildren(
    ...(monitor?.alerts?.length && monitor.state !== "running"
      ? [
          el(
            "p",
            "The watcher is not running. These were true at its last check and may be over.",
            "note",
          ),
        ]
      : []),
    ...(monitor?.alerts ?? []).map((alert) =>
      alertNode(`${alert.agent} · ${alert.task ?? "General"} · ${alert.text}`),
    ),
  );
  showHealth("watchdog-status", watchdog?.state ?? "unavailable");
  $("watchdog-note").replaceChildren(
    fields([
      ["Last check", watchdog?.checkedAt ? timeEl(watchdog.checkedAt) : null],
      ["Next check", watchdog?.nextCheck ? date(watchdog.nextCheck) : null],
      ["Recovery", "Disabled"],
      [
        "Unavailable signals",
        watchdog?.unavailableSignals?.join(", "),
        watchdog?.unavailableSignals ? "None" : "Unknown",
      ],
    ]),
  );
  const codes = watchdog?.codes ?? [];
  const over = watchdog?.stale === true || watchdog?.state === "stale";
  $("watchdog-alerts").replaceChildren(
    ...(over && codes.length
      ? [
          el(
            "p",
            "The watchdog is not running. These were true at its last check and may be over.",
            "note",
          ),
        ]
      : []),
    ...codes.map((code) => alertNode(`${watchdogMessage(code)}.`)),
    ...(!over && codes.length
      ? [
          el(
            "p",
            "The watchdog keeps seeing this. Check it before you retry anything.",
            "note",
          ),
        ]
      : []),
  );
  const orphans = store.data.orphanAssignments ?? [];
  $("orphans-panel").hidden = !orphans.length;
  $("orphans-count").textContent = orphans.length ? String(orphans.length) : "";
  const orphanList = el("ul", undefined, "link-list");
  for (const orphan of orphans) {
    const row = el("li");
    row.append(
      link(hrefFor("tasks", { task: orphan.task }), orphan.task, "mono"),
      " · owner ",
      orphan.assignment?.owner
        ? agentLink(orphan.assignment.owner)
        : el("span", "unknown", "is-unknown"),
    );
    orphanList.append(row);
  }
  $("orphans").replaceChildren(orphanList);
  const notes = $("milestones");
  notes.replaceChildren(
    ...(store.data.milestoneStatus
      ? noteBlocks(store.data.milestoneStatus)
      : ["No project status notes found at the configured path."]),
  );
  notes.classList.toggle("is-unknown", !store.data.milestoneStatus);
}
