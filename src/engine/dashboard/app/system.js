import { healthBadge } from "./badges.js";
import { COMMANDS, supervisorIdle, unsupervisedText } from "./config-core.js";
import { supervisorControls } from "./controls.js";
import { el, fields, link, section } from "./dom.js";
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
            ? "all agents (instance hold)"
            : (headless.held ?? []).join(", "),
          "none",
        ],
        [
          "Disk config",
          headless.diskConfigAvailable ? "readable" : "unavailable",
        ],
        ["Loaded config", headless.configState, "unknown"],
        ["Reload", reload ? reloadText(reload) : null, "not reported"],
      ]
    : [];
  const attention = headless?.attention;
  if (attention)
    rows.push(
      ["Backlog", attention.backlog, "unknown"],
      [
        "Oldest unhandled",
        attention.oldestUnhandledAt
          ? timeEl(attention.oldestUnhandledAt)
          : null,
        "none",
      ],
      [
        "Planning started",
        attention.planningSince ? timeEl(attention.planningSince) : null,
        "not planning",
      ],
    );
  $("headless-note").replaceChildren(
    headless?.checkedAt
      ? fields(rows)
      : el(
          "p",
          headless?.state === "unavailable"
            ? "The supervisor state cannot be read, so holds, pauses and past runs are unknown."
            : "The supervisor has not run in this project yet.",
          "note",
        ),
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
          el("p", "No agent starts work until the supervisor runs.", "note"),
          commandList([COMMANDS.start], "system"),
        ]
      : []),
    ...(!left && headless?.state === "stale"
      ? [
          el(
            "p",
            "The supervisor has stopped reporting. If it is no longer running, start it again: that is refused while another one still runs.",
            "note",
          ),
          commandList([COMMANDS.status, COMMANDS.start], "system"),
        ]
      : []),
  );
  const budgets = headless?.budgets;
  $("headless-budgets").replaceChildren(
    budgets
      ? section(
          `Limits (${headless.budgetsSource ?? "unknown source"})`,
          fields([
            ["Concurrent agents", formatCount(budgets.maxParallel)],
            ["Minutes per run", formatCount(budgets.maxRunMinutes)],
            ["Runs per agent per hour", formatCount(budgets.maxRunsPerHour)],
            [
              "Check interval",
              formatCount(budgets.intervalSeconds) === null
                ? null
                : `${formatCount(budgets.intervalSeconds)}s`,
            ],
          ]),
        )
      : el("p", "Supervisor budgets unavailable", "note"),
  );
  const stop = supervisorControls();
  if (stop) $("headless-budgets").append(stop);
  const notice = instanceHoldNotice(headless);
  if (notice) $("headless-budgets").append(notice);
  const monitor = store.data.monitor;
  const watchdog = store.data.watchdog;
  showHealth("monitor-status", monitor?.state ?? "not-started");
  $("monitor-note").textContent = monitor?.checkedAt
    ? `Last watcher check: ${date(monitor.checkedAt)}. ${monitor.error ?? "Reports are observations; agents still post their own progress and answers."}`
    : "Start with crewplane monitor. The dashboard continues reading the live board independently.";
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
      ["Recovery", "disabled"],
      [
        "Unavailable signals",
        watchdog?.unavailableSignals?.join(", "),
        watchdog?.unavailableSignals ? "none" : "unknown",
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
    ...codes.map((code) =>
      alertNode(
        over
          ? `${watchdogMessage(code)}.`
          : `${watchdogMessage(code)}. The watchdog keeps seeing this; check it before you retry anything.`,
      ),
    ),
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
  notes.textContent =
    store.data.milestoneStatus ||
    "No project status notes found at the configured path.";
  notes.classList.toggle("is-unknown", !store.data.milestoneStatus);
}
