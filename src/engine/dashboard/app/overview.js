import { agentRecords, lastRun } from "./agents.js";
import {
  atHourlyLimit,
  currentMonitorAlerts,
  holdPending,
  isCheckpointed,
  runningNote,
  runningProcesses,
  staleText,
  tasksNotAllowed,
  unsupervisedRun,
} from "./attention-core.js";
import { needsAttention } from "./audit-core.js";
import { configResource, logResource } from "./aux.js";
import { badge, healthBadge, processBadge } from "./badges.js";
import {
  describeProblem,
  supervisorIdle,
  unsupervisedText,
} from "./config-core.js";
import { decisionBlock, shownDecisions } from "./controls.js";
import { decisionFor, pendingDecisions } from "./decisions.js";
import { el, emptyState, firstLine, link } from "./dom.js";
import { instanceHoldNotice } from "./hold-notice.js";
import { stateLabels, stateTones, watchdogMessage } from "./labels.js";
import { agentLink, noTasksText, taskLink, taskTitle } from "./links.js";
import {
  openCount,
  reviewNote,
  settledRequest,
  unlistedOpen,
  unreadableOpen,
  unreadableOpenText,
  waitingCount,
} from "./messages-core.js";
import { hrefFor } from "./route.js";
import { $, store } from "./store.js";
import { unassignedRow } from "./task-next-core.js";
import { date } from "./time.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Refused, out-of-date and invalid commands from the last day, newest first. */
function recentRefusals(now = Date.now()) {
  return [...(logResource.state.data?.entries ?? [])]
    .filter(
      (entry) =>
        needsAttention(entry) &&
        Number.isFinite(Date.parse(entry.at ?? "")) &&
        now - Date.parse(entry.at) <= DAY_MS,
    )
    .sort((a, b) => b.seq - a.seq);
}
/** The first problem in words, then its code. */
function problemSummary(problems) {
  const { title, code, lane } = describeProblem(problems[0]);
  return `${title}${lane ? ` on ${lane}` : ""} (${code})${problems.length > 1 ? " and more" : ""}`;
}
/** Whether the first text says all of the second, word for word. */
const saysAll = (whole, part) => {
  const words = (text) =>
    ` ${String(text ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .join(" ")} `;
  return words(part).trim() !== "" && words(whole).includes(words(part));
};
/** `decisions` are the ones the block above the list shows. */
function attentionItems(decisions) {
  const items = [];
  const add = (weight, tone, type, title, note, href) => {
    const item = { weight, tone, type, title, note, href, count: 1 };
    items.push(item);
    return item;
  };
  const system = hrefFor("system");
  const headless = store.data.headless;
  if (store.data.boardUnavailable)
    add(
      0,
      "danger",
      "Board",
      "The project board cannot be read",
      "Agents may still be running. The message at the top says what is wrong and what to do; you can halt agents from here or with crewplane cancel.",
      system,
    );
  const left = unsupervisedText(headless);
  if (left)
    add(
      0,
      "danger",
      "Agents",
      left.title,
      `${left.who}. System shows how to end ${left.count === 1 ? "it" : "them"}.`,
      system,
    ).count = left.count;
  if (headless?.state === "stale")
    add(
      0,
      "danger",
      "Supervisor",
      "Supervisor heartbeat is stale",
      `Last check ${date(headless.checkedAt)}`,
      system,
    );
  // Stopping on purpose is no fault, but work that waits for it is worth saying.
  if (
    supervisorIdle(headless?.state) &&
    configResource.state.data?.state === "valid" &&
    (pendingDecisions().length ||
      store.data.tasks.some((task) =>
        ["assigned", "working", "blocked"].includes(task.state),
      ))
  )
    add(
      0,
      "warning",
      "Supervisor",
      "Supervisor is not running: no agent will start work",
      "Work is waiting. System shows how to start it.",
      system,
    );
  // Nothing waits yet, but a new project should not look finished either.
  else if (
    headless?.state === "not-started" &&
    configResource.state.data?.state === "valid"
  )
    add(
      2,
      "info",
      "Supervisor",
      "The supervisor has not been started yet",
      "Agents work only while it runs. System shows how to start it.",
      system,
    );
  if (headless?.state === "unavailable")
    add(
      1,
      "warning",
      "Supervisor",
      "Supervisor state is unavailable",
      "Process observations cannot be read.",
      system,
    );
  if (/reload required/.test(headless?.configState ?? ""))
    add(
      1,
      "warning",
      "Supervisor",
      "Disk configuration differs from runtime",
      "A reload is required before the new configuration applies.",
      system,
    );
  if (headless?.configReload?.outcome === "invalid")
    add(
      1,
      "warning",
      "Supervisor",
      "Configuration reload was rejected",
      headless.configReload.errorCode ?? "Invalid configuration",
      system,
    );
  const watchdog = store.data.watchdog;
  const watchdogStale = watchdog?.stale === true || watchdog?.state === "stale";
  // A stale check says what was true then: only its age is news.
  for (const code of watchdogStale ? [] : (watchdog?.codes ?? []))
    add(
      0,
      "danger",
      "Watchdog",
      watchdogMessage(code),
      "The watchdog keeps reporting this. Check it before you retry.",
      system,
    );
  if (watchdogStale)
    add(
      1,
      "warning",
      "Watchdog",
      "Watchdog check is stale",
      `It is not running, so nothing checks the supervisor independently. Last check ${date(watchdog.checkedAt)}`,
      system,
    );
  for (const alert of currentMonitorAlerts(
    store.data.monitor,
    store.data.tasks,
  ))
    add(
      3,
      "warning",
      "Monitor",
      `${alert.agent}: ${firstLine(alert.text, 120)}`,
      alert.task ?? "General",
      alert.task ? hrefFor("tasks", { task: alert.task }) : system,
    );
  // The decision block above the list asks these already.
  const deciding = new Set(decisions.map((d) => d.lane));
  for (const lane of headless?.lanes ?? []) {
    // Listed above, with its PID, as an agent without a supervisor.
    if (unsupervisedRun(headless, lane.lane)) continue;
    if (lane.status === "stale") {
      const { title, note } = staleText(lane);
      add(
        1,
        "danger",
        "Agent",
        title,
        note,
        hrefFor("agents", { agent: lane.lane }),
      );
    } else if (holdPending(lane))
      add(
        2,
        "warning",
        "Agent",
        `${lane.lane} is on hold and still running`,
        "It finishes the current run and starts nothing more until the hold is lifted.",
        hrefFor("agents", { agent: lane.lane }),
      );
    else if (atHourlyLimit(lane))
      add(
        2,
        "warning",
        "Agent",
        `${lane.lane} has reached its hourly run limit`,
        `${lane.usage?.runsLastHour ?? "All"} runs in the last hour. It starts nothing before ${date(lane.scheduling.nextEligibleAt)}.`,
        hrefFor("agents", { agent: lane.lane }),
      );
    else if (lane.pauseKind === "failure" && lane.cancelled)
      add(
        2,
        "warning",
        "Agent",
        `The run of ${lane.lane} was cancelled`,
        "It stays paused until you retry it.",
        hrefFor("agents", { agent: lane.lane }),
      );
    else if (["failure", "no-progress"].includes(lane.pauseKind))
      add(
        1,
        "danger",
        "Agent",
        lane.pauseKind === "failure"
          ? `${lane.lane} stopped after a failure`
          : `${lane.lane} stopped: its runs made no progress`,
        firstLine(lane.reason, 120),
        hrefFor("agents", { agent: lane.lane }),
      );
    // The decision has its own card; a hold on the same agent does not.
    else if (
      lane.status === "paused" &&
      !(lane.pauseKind === "decision" && deciding.has(lane.lane))
    )
      add(
        2,
        "warning",
        "Agent",
        `${lane.lane} is paused`,
        firstLine(lane.reason, 120),
        hrefFor("agents", { agent: lane.lane }),
      );
  }
  for (const task of store.data.tasks) {
    const checkpoint = isCheckpointed(task);
    // Its owner reported the block to ask what the card above asks.
    const asked =
      !checkpoint &&
      decisions.some(
        (d) => !d.advisory && d.task === task.id && d.lane === task.owner,
      );
    if (task.state === "blocked" && !asked)
      add(
        3,
        checkpoint ? "warning" : "danger",
        checkpoint ? "Checkpoint" : "Blocked",
        `${task.id} · ${taskTitle(task)}`,
        firstLine(task.live?.status?.text, 120) || `Owner ${task.owner}`,
        hrefFor("tasks", { task: task.id }),
      );
  }
  for (const task of tasksNotAllowed(store.data.tasks, headless?.lanes))
    add(
      1,
      "warning",
      "Not allowed",
      `${task.id} is assigned but no agent may run it`,
      "It is not in allowedTasks. Stop the supervisor, rerun crewplane setup (or add it to your own configuration file and run crewplane configure), then start again.",
      hrefFor("tasks", { task: task.id }),
    );
  const hidden = unreadableOpen(store.data);
  if (hidden)
    add(
      0,
      "danger",
      "Attention",
      `${hidden} open ${hidden === 1 ? "question or request" : "questions or requests"} this dashboard cannot read`,
      unreadableOpenText(store.data),
      hrefFor("messages", { filter: "open" }),
    ).count = hidden;
  for (const message of store.data.unanswered) {
    // Nobody is going to answer it, and nobody needs to.
    if (settledRequest(store.data, message.id)) continue;
    // The card above shows every word of it.
    if (
      decisions.some(
        (d) =>
          d.lane === message.from &&
          d.task === (message.task ?? null) &&
          message.kind === "question" &&
          saysAll(d.question, message.text),
      )
    )
      continue;
    add(
      4,
      "warning",
      message.kind === "request" ? "Request" : "Question",
      firstLine(message.text, 160),
      `${message.from} → ${message.to} · ${reviewNote(store.data, message.id) ?? message.task ?? "General"}`,
      hrefFor("messages", { filter: "open", thread: message.id }),
    );
  }
  const unlisted = unlistedOpen(store.data);
  if (unlisted)
    add(
      4,
      "warning",
      "Question",
      `${unlisted} more open ${unlisted === 1 ? "question or request" : "questions and requests"} not listed here`,
      `The newest ${store.data.unanswered.length} are listed; ${openCount(store.data)} are open.`,
      hrefFor("messages", { filter: "open" }),
    ).count = unlisted;
  for (const task of store.data.tasks) {
    if (task.state === "review")
      add(
        5,
        "warning",
        "Awaiting review",
        `${task.id} · ${taskTitle(task)}`,
        task.scheduling?.label ?? "Waiting for the coordinator's decision",
        hrefFor("tasks", { task: task.id }),
      );
  }
  const unassigned = unassignedRow(store.data);
  if (unassigned)
    add(
      6,
      "info",
      "Not assigned",
      unassigned.title,
      unassigned.note,
      hrefFor("tasks", { task: unassigned.task }),
    ).count = unassigned.count;
  const config = configResource.state.data;
  if (config?.problems?.length)
    add(
      1,
      "danger",
      "Setup",
      `Configuration problems (${config.problems.length}${config.problemsTruncated ? "+" : ""})`,
      problemSummary(config.problems),
      hrefFor("setup"),
    );
  const recent = recentRefusals();
  if (recent.length)
    add(
      3,
      "warning",
      "Control log",
      `Commands that were not applied (${recent.length})`,
      `Latest: ${recent[0].action ?? "command"} · ${recent[0].reason ?? recent[0].outcome} in the last 24 hours`,
      hrefFor("audit"),
    );
  for (const orphan of store.data.orphanAssignments ?? [])
    add(
      6,
      "warning",
      "Orphan",
      `${orphan.task} has an assignment but no task card`,
      `Owner ${orphan.assignment?.owner ?? "unknown"}`,
      hrefFor("tasks", { task: orphan.task }),
    );
  return items.sort((a, b) => a.weight - b.weight);
}
function attentionRow(item) {
  const row = el("li", undefined, "attention-row");
  const anchor = link(item.href, undefined, "attention-link");
  // Several rows lead to the same view, so the address alone names none of them.
  anchor.dataset.focusKey = `attention:${item.type}:${item.title}`;
  const body = el("span", undefined, "attention-body");
  body.append(
    el("span", item.title, "attention-title"),
    el("span", item.note, "attention-note"),
  );
  anchor.append(badge(item.type, item.tone), body);
  row.append(anchor);
  return row;
}
function renderAttention() {
  const shown = shownDecisions();
  const items = attentionItems(
    shown.map(([lane, entry]) => decisionFor(lane, entry) ?? { lane }),
  );
  const total = items.reduce((sum, item) => sum + item.count, shown.length);
  $("attention-count").textContent = total ? String(total) : "";
  const host = $("attention");
  const decisions = decisionBlock();
  $("overview-grid").classList.toggle("is-calm", !total);
  if (!items.length) {
    host.replaceChildren(
      decisions ??
        emptyState(
          "Nothing needs attention in this snapshot.",
          "No blocked tasks, open questions, submissions or health alerts were reported.",
        ),
    );
    return;
  }
  const list = el("ol", undefined, "attention-list");
  list.append(...items.slice(0, 8).map(attentionRow));
  const nodes = [...(decisions ? [decisions] : []), list];
  if (items.length > 8) {
    const more = el("details", undefined, "disclosure");
    more.dataset.key = "attention-more";
    const rest = el("ol", undefined, "attention-list");
    rest.append(...items.slice(8).map(attentionRow));
    // The badge sums what each row stands for; so does this count, so the
    // rows shown plus "more" always equal the badge.
    const hidden = items.slice(8).reduce((sum, item) => sum + item.count, 0);
    more.append(el("summary", `${hidden} more`), rest);
    nodes.push(more);
  }
  host.replaceChildren(...nodes);
}
/** A count from the board, or a dash while the board has not been read. */
const known = (count) => (store.partial ? "–" : count);
// Finished work first, so that the strip fills from the left as work is done.
const LEDGER = [
  "completed",
  "review",
  "working",
  "blocked",
  "assigned",
  "todo",
  "cancelled",
];
function taskCounts() {
  return LEDGER.map((state) => [
    state,
    store.data.tasks.filter((task) => task.state === state).length,
  ]).filter(([state, count]) => count || state !== "cancelled");
}
/** Every count the page has, in one line; the strip above draws the tasks. */
function renderMetrics() {
  const processes = runningProcesses(store.data.headless);
  const doubt = runningNote(processes);
  const total = store.data.tasks.length;
  const metric = (count, label, href, { tone, className } = {}) => {
    const node = link(href, undefined, `metric ${className ?? ""}`.trim());
    if (tone) {
      const mark = el("span", undefined, `metric-mark badge tone-${tone}`);
      mark.append(el("span", undefined, "badge-dot"));
      node.append(mark);
    }
    node.append(el("strong", String(count)), el("span", label));
    if (count === 0) node.classList.add("is-zero");
    return node;
  };
  $("metrics").replaceChildren(
    // A zero read from a board that cannot be read would be a claim.
    metric(known(total), "Tracked tasks", hrefFor("tasks")),
    ...(total ? taskCounts() : []).map(([state, count]) =>
      metric(count, stateLabels[state], hrefFor("tasks", { state }), {
        tone: stateTones[state],
      }),
    ),
    metric(
      known(waitingCount(store.data)),
      "Open questions / requests",
      hrefFor("messages", { filter: "open" }),
      { className: "metric-other" },
    ),
    metric(
      // Nor can a state that cannot be read say that nothing runs.
      processes.count ?? "–",
      doubt ? `Running processes (${doubt})` : "Running processes",
      doubt ? hrefFor("system") : hrefFor("agents", { status: "running" }),
    ),
  );
}
function renderHealthSummary() {
  const headless = store.data.headless;
  const rows = [
    ["Supervisor", headless?.state ?? "unknown"],
    ["Watcher", store.data.monitor?.state ?? "unknown"],
    ["Watchdog", store.data.watchdog?.state ?? "unknown"],
  ];
  const list = el("ul", undefined, "health-list");
  for (const [label, state] of rows) {
    const row = el("li");
    row.append(el("span", label), healthBadge(state));
    list.append(row);
  }
  const held = headless?.instanceHeld
    ? ["all agents (instance hold)"]
    : (headless?.held ?? []);
  const nodes = [list];
  if (held.length) nodes.push(el("p", `Held: ${held.join(", ")}`, "note"));
  $("health-summary").replaceChildren(...nodes);
}
function renderTaskSummary() {
  const total = store.data.tasks.length;
  const host = $("task-summary");
  if (!total) {
    host.replaceChildren(emptyState(...noTasksText(store.data, store.partial)));
    return;
  }
  const counts = taskCounts();
  const bar = el("div", undefined, "stack");
  bar.setAttribute("role", "img");
  bar.setAttribute(
    "aria-label",
    counts.map(([s, n]) => `${stateLabels[s]}: ${n}`).join(", "),
  );
  for (const [state, count] of counts) {
    if (!count) continue;
    const segment = el(
      "span",
      undefined,
      `stack-segment tone-${stateTones[state]}`,
    );
    segment.style.flexGrow = String(count);
    bar.append(segment);
  }
  host.replaceChildren(bar);
}
function renderAgentSummary() {
  const agents = agentRecords();
  const host = $("agent-summary");
  if (!agents.length) {
    host.replaceChildren(
      emptyState(
        "No agents configured or assigned yet.",
        "Agents appear once a task is assigned or the supervisor is configured.",
      ),
    );
    return;
  }
  const list = el("ul", undefined, "agent-glance");
  for (const agent of agents.slice(0, 8)) {
    const row = el("li");
    row.dataset.lane = agent.lane;
    const task = store.data.tasks.find((t) => t.id === agent.task);
    const time = lastRun(agent);
    row.append(
      agentLink(agent.lane, "agent-glance-name"),
      processBadge(agent),
      agent.task
        ? taskLink(
            agent.task,
            "agent-glance-task",
            task ? `${agent.task} · ${taskTitle(task)}` : agent.task,
          )
        : el("span", "No task", "agent-glance-task is-unknown"),
      ...(time ? [time] : []),
    );
    list.append(row);
  }
  const nodes = [list];
  if (agents.length > 8)
    nodes.push(
      link(hrefFor("agents"), `All ${agents.length} agents`, "panel-link"),
    );
  host.replaceChildren(...nodes);
}
export function renderOverview() {
  $("overview-hold").replaceChildren(
    ...[instanceHoldNotice(store.data.headless)].filter(Boolean),
  );
  renderMetrics();
  renderAttention();
  renderHealthSummary();
  renderTaskSummary();
  renderAgentSummary();
}
