import {
  cancelCommand,
  confirmCleanupCommand,
  resumeCommand,
  retryCommand,
} from "./answer-core.js";
import {
  atHourlyLimit,
  holdPending,
  unsupervisedRun,
} from "./attention-core.js";
import { configResource } from "./aux.js";
import { processBadge, progressBadge } from "./badges.js";
import { controlsActive, laneControls } from "./controls.js";
import { pendingDecisions, requestBlock, requestLabel } from "./decisions.js";
import {
  closeLink,
  detailHeading,
  el,
  emptyState,
  fields,
  includesText,
  link,
  section,
} from "./dom.js";
import { clearButton, syncClear } from "./filters.js";
import { formatCount } from "./format.js";
import { instanceHoldNotice, RESUME_ALL_COMMAND } from "./hold-notice.js";
import { PROCESS_ORDER, progressLabels } from "./labels.js";
import { taskLink, taskTitle } from "./links.js";
import { hrefFor } from "./route.js";
import { isQueued, scheduleText } from "./schedule-core.js";
import { $, store } from "./store.js";
import { date, heartbeatNode, timeEl } from "./time.js";
import { commandLine } from "./view-parts.js";

export function agentRecords() {
  const { headless } = store.data;
  const lanes = (headless?.lanes ?? []).map((lane) => ({
    ...lane,
    queued: isQueued(headless, lane),
    unsupervised: unsupervisedRun(headless, lane.lane),
  }));
  const known = new Set(lanes.map((lane) => lane.lane));
  const owners = [
    ...new Set(
      store.data.tasks
        .map((task) => task.owner)
        .filter((owner) => owner !== "—" && !known.has(owner)),
    ),
  ].map((owner) => ({ lane: owner, status: null, ownerOnly: true }));
  const rank = (status) => {
    const index = PROCESS_ORDER.indexOf(status);
    return index === -1 ? PROCESS_ORDER.length : index;
  };
  return [...lanes, ...owners].sort(
    (a, b) =>
      rank(a.status) - rank(b.status) ||
      a.lane.localeCompare(b.lane, undefined, { numeric: true }),
  );
}
/** When its run started, or when its last one ended; null without a run. */
export function lastRun(agent) {
  const live = ["running", "stale"].includes(agent.status);
  const at = live ? agent.startedAt : (agent.finishedAt ?? agent.startedAt);
  if (!at) return null;
  const node = el("span", undefined, "last-run");
  node.append(live || !agent.finishedAt ? "Started " : "Ended ", timeEl(at));
  return node;
}
const reportBadge = (agent) =>
  progressBadge(
    agent.taskStatus ?? null,
    Boolean(agent.task),
    store.data.tasks.find((task) => task.id === agent.task),
  );
function agentMatches(agent, params) {
  if (params.status) {
    if (params.status === "unknown") {
      if (agent.status) return false;
    } else if (agent.status !== params.status) return false;
  }
  return includesText(
    `${agent.lane} ${agent.task ?? ""} ${agent.configuredModel ?? ""} ${agent.observedModel ?? ""} ${agent.status ?? ""}`,
    params.q,
  );
}
function pairLine(label, value, field) {
  const line = el("div", undefined, "pair-line");
  line.dataset.field = field;
  const missing = value === null || value === undefined || value === "";
  line.append(
    el("span", label, "pair-label"),
    el(
      "span",
      missing ? "Not recorded" : String(value),
      missing ? "pair-value is-unknown" : "pair-value",
    ),
  );
  return line;
}
function pairCell(label, configured, observed, prefix) {
  const wrap = el("div", undefined, "pair");
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", label);
  // What was asked for is what runs: one value says both.
  if (configured && configured === observed) {
    const line = el("div", configured, "pair-line pair-value");
    line.dataset.field = `configured-${prefix}`;
    wrap.append(line);
    return wrap;
  }
  wrap.append(
    pairLine("Configured", configured, `configured-${prefix}`),
    pairLine("Observed", observed, `observed-${prefix}`),
  );
  return wrap;
}
function agentRow(agent) {
  const selected = store.route.params.agent === agent.lane;
  const row = el("tr", undefined, selected ? "is-selected" : undefined);
  row.setAttribute("role", "row");
  row.dataset.lane = agent.lane;
  const cell = (label, ...children) => {
    const node = el("td");
    node.setAttribute("role", "cell");
    node.dataset.label = label;
    node.append(...children);
    return node;
  };
  const name = link(
    hrefFor("agents", { ...store.route.params, agent: agent.lane }),
    agent.lane,
    "agent-name",
  );
  name.dataset.focusKey = `agent:${agent.lane}`;
  if (selected) name.setAttribute("aria-current", "true");
  const task = store.data.tasks.find((t) => t.id === agent.task);
  row.append(
    cell("Agent", name),
    cell("Process", processBadge(agent)),
    cell("Task progress", reportBadge(agent)),
    cell(
      "Task",
      ...(agent.task
        ? [
            taskLink(agent.task, "mono"),
            ...(task ? [el("span", taskTitle(task), "agent-task-title")] : []),
          ]
        : [el("span", "None", "is-unknown")]),
    ),
    cell("Last run", lastRun(agent) ?? el("span", "None", "is-unknown")),
    cell(
      "Model",
      pairCell("Model", agent.configuredModel, agent.observedModel, "model"),
    ),
    cell(
      "Harness",
      pairCell(
        "Harness",
        agent.configuredHarness,
        agent.observedHarness,
        "harness",
      ),
    ),
  );
  return row;
}
export function renderAgents() {
  const params = store.route.params;
  const all = agentRecords();
  const rows = all.filter((agent) => agentMatches(agent, params));
  $("agent-count").textContent = `${rows.length} of ${all.length} agents`;
  syncClear("agents");
  const headless = store.data.headless;
  const budgets = headless?.budgets;
  $("agents-supervisor").textContent = [
    [budgets?.maxParallel, "at once"],
    [
      budgets?.maxRunsPerHour,
      "runs per hour each, unless an agent has its own limit",
    ],
  ]
    .filter(([value]) => formatCount(value ?? null) !== null)
    .map(([value, label]) => `${formatCount(value)} ${label}`)
    .map((text, index) => (index ? text : `Up to ${text}`))
    .join(", ");
  $("agents-hold").replaceChildren(
    ...[instanceHoldNotice(headless)].filter(Boolean),
  );
  const host = $("headless-lanes");
  if (!all.length) {
    host.replaceChildren(
      emptyState(
        "No agents configured or assigned yet.",
        "Agents appear once a task is assigned or the supervisor is configured.",
      ),
    );
  } else if (!rows.length) {
    const empty = emptyState("No agents match these filters.");
    empty.append(clearButton("agents"));
    host.replaceChildren(empty);
  } else {
    const table = el("table", undefined, "agents-table");
    table.setAttribute("role", "table");
    table.setAttribute("aria-label", "Agents");
    const head = el("thead");
    head.setAttribute("role", "rowgroup");
    const header = el("tr");
    header.setAttribute("role", "row");
    for (const label of [
      "Agent",
      "Process",
      "Task progress",
      "Task",
      "Last run",
      "Model",
      "Harness",
    ]) {
      const th = el("th", label);
      th.setAttribute("role", "columnheader");
      th.scope = "col";
      th.dataset.label = label;
      header.append(th);
    }
    head.append(header);
    const body = el("tbody");
    body.setAttribute("role", "rowgroup");
    body.append(...rows.map(agentRow));
    table.append(head, body);
    host.replaceChildren(table);
  }
  renderAgentDetail(all);
}
/** An agent whose supervisor is gone: what that means and how to end it. */
function unsupervisedNotes(agent) {
  const { runId, pid, verified } = agent.unsupervised;
  const command = verified ? cancelCommand(agent.lane, runId) : null;
  const reason = (text) => el("p", text, "agent-callout-reason");
  const nodes = [
    reason(
      `${verified ? "It is still running" : "It may still be running"} without a supervisor (PID ${pid}).`,
    ),
    el(
      "p",
      "No time limit applies to it, and the supervisor will not start until it has ended.",
    ),
  ];
  if (command && controlsActive())
    nodes.push(
      el(
        "p",
        "Cancel run ends it. The agent then stays paused until you retry it.",
      ),
    );
  else if (command)
    nodes.push(
      el("p", "To end it, run this in the project's terminal:"),
      commandLine(command, "the cancel command"),
    );
  else {
    const line = el(
      "p",
      "Crewplane cannot prove that this process is the agent it launched, so it does not end it. ",
    );
    line.append(link(hrefFor("system"), "System shows what to do"));
    nodes.push(line);
  }
  return nodes;
}
/** On a page without controls: the commands that let the agent run again. */
function recoveryNotes(agent) {
  if (controlsActive() || agent.unsupervised) return [];
  const { headless } = store.data;
  const steps = [];
  const step = (text, command, what) =>
    command && steps.push(el("p", text), commandLine(command, what));
  if (agent.held) {
    if (headless.instanceHeld)
      step(
        "To lift the hold on all agents:",
        RESUME_ALL_COMMAND,
        "the resume command for all agents",
      );
    if (headless.held?.includes(agent.lane))
      step(
        "To lift the hold on this agent:",
        resumeCommand(agent.lane),
        "the resume command",
      );
  } else if (["failure", "no-progress"].includes(agent.pauseKind)) {
    if (agent.cleanupUnverified)
      step(
        "Make sure that no process of its last run is left. Then, to let it run again:",
        confirmCleanupCommand(agent.lane, agent.task),
        "the retry command",
      );
    else
      step(
        "To let it run again:",
        retryCommand(agent.lane),
        "the retry command",
      );
  }
  if (!steps.length) return [];
  if (headless.state !== "running")
    steps.unshift(
      el(
        "p",
        "The supervisor is not running. Start it first with crewplane start: it does not accept a command from before its start.",
      ),
    );
  steps.push(
    el(
      "p",
      "This page is read-only. Run the command in the project's terminal, or use the controls URL that crewplane dashboard --controls true prints.",
      "note",
    ),
  );
  return steps;
}
/** Why the agent is not working and what it asks, above the controls that answer it. */
function attentionCallout(agent) {
  const left = agent.unsupervised;
  const stopped = !left && ["paused", "stale"].includes(agent.status);
  const decisions = pendingDecisions().filter((d) => d.lane === agent.lane);
  const limited = atHourlyLimit(agent);
  const held = agent.status === "running" && holdPending(agent);
  if (
    !left &&
    !stopped &&
    !limited &&
    !held &&
    !agent.queued &&
    !decisions.length
  )
    return null;
  const box = el("div", undefined, "agent-callout");
  if (left) box.append(...unsupervisedNotes(agent));
  if (agent.queued)
    box.append(
      el("p", `Queued: ${scheduleText(agent)}`, "agent-callout-reason"),
    );
  if (held)
    box.append(
      el(
        "p",
        "On hold: it finishes the current run and starts nothing more until the hold is lifted.",
        "agent-callout-reason",
      ),
    );
  if (limited)
    box.append(
      el(
        "p",
        `Hourly run limit reached. It starts nothing before ${date(agent.scheduling.nextEligibleAt)}.`,
        "agent-callout-reason",
      ),
    );
  if (stopped)
    box.append(
      el(
        "p",
        `${agent.status === "paused" ? "Paused" : "Stale"}: ${agent.reason || "no reason was recorded"}`,
        "agent-callout-reason",
      ),
    );
  for (const decision of decisions)
    box.append(
      requestBlock(agent.lane, decision, {
        title:
          decision.task && decision.task !== agent.task
            ? `${requestLabel(decision)} (${decision.task})`
            : undefined,
      }),
    );
  box.append(...recoveryNotes(agent));
  if (stopped || left)
    box.append(link(hrefFor("runs", { lane: agent.lane }), "See its runs"));
  return box;
}
/** Whether a message names this agent: one loaded here, or one the board counts. */
const inMessages = (id) =>
  Object.hasOwn(store.data.messageCounts?.byAgent ?? {}, id) ||
  store.data.messages.some((m) => m.from === id || m.to === id);
function renderAgentDetail(all) {
  const pane = $("agent-detail");
  const split = $("agents-split");
  const id = store.route.params.agent;
  split.classList.toggle("has-detail", Boolean(id));
  pane.hidden = !id;
  if (!id) {
    pane.replaceChildren();
    return;
  }
  const closeHref = hrefFor("agents", {
    ...store.route.params,
    agent: undefined,
  });
  pane.setAttribute("aria-labelledby", "agent-detail-title");
  const agent = all.find((candidate) => candidate.lane === id);
  const links = el("div", undefined, "detail-actions");
  links.append(
    link(hrefFor("tasks", { agent: id }), "Tasks"),
    link(hrefFor("messages", { filter: "all", agent: id }), "Messages"),
    link(hrefFor("runs", { lane: id }), "Runs"),
  );
  if (!agent || agent.ownerOnly) {
    pane.replaceChildren(
      closeLink(closeHref, "Close agent details"),
      detailHeading(id, "agent-detail-title"),
      agent || inMessages(id)
        ? emptyState(
            "No process record for this agent.",
            "It is named in task or message data, but the supervisor has not recorded a run. Model and process state are unknown.",
          )
        : emptyState(
            "No agent of this name is known.",
            "It is not in the configuration, and no task or loaded message names it. Check the link, or close this to see all agents.",
          ),
      links,
    );
    return;
  }
  const alive =
    agent.processAlive === null
      ? "unknown"
      : agent.processAlive
        ? "observed alive"
        : "not alive";
  const mono = (value) => (value ? el("span", String(value), "mono") : null);
  const usage = agent.usage ?? {};
  const limits = configResource.state.data?.lanes?.find(
    (lane) => lane.id === agent.lane,
  )?.budgets;
  const runs = formatCount(limits?.effectiveMaxRunsPerHour ?? null);
  const minutes = formatCount(limits?.effectiveMaxRunMinutes ?? null);
  const others = (agent.assignments ?? []).filter(
    (assignment) => assignment.task !== agent.task,
  );
  const assignments = el("ul", undefined, "link-list");
  for (const assignment of others) {
    const row = el("li");
    row.append(
      taskLink(assignment.task, "mono"),
      ` · ${progressLabels[assignment.state] ?? assignment.state}`,
    );
    assignments.append(row);
  }
  const task = store.data.tasks.find((t) => t.id === agent.task);
  const header = el("div", undefined, "detail-header");
  const tags = el("div", undefined, "detail-tags");
  tags.append(processBadge(agent), reportBadge(agent));
  header.append(detailHeading(agent.lane, "agent-detail-title"), tags, links);
  const callout = attentionCallout(agent);
  pane.replaceChildren(
    closeLink(closeHref, "Close agent details"),
    header,
    ...(callout ? [callout] : []),
    ...[laneControls(agent.lane)].filter(Boolean),
    ...(agent.waitingNotes?.count
      ? [
          section(
            "Operator notes",
            el(
              "p",
              `${agent.waitingNotes.count === 1 ? "1 note waits" : `${agent.waitingNotes.count} notes wait`} for ${agent.enabled === false ? "this agent, which is disabled and will not run until it is enabled" : "its next run"}.${agent.waitingNotes.since ? ` The oldest was queued ${date(agent.waitingNotes.since)}.` : ""}`,
            ),
            el(
              "p",
              "What a note says is shown to the agent only, not on this page.",
              "note",
            ),
          ),
        ]
      : []),
    section(
      "Work",
      fields([
        [
          "Task",
          agent.task
            ? taskLink(
                agent.task,
                undefined,
                task ? `${agent.task} · ${taskTitle(task)}` : agent.task,
              )
            : null,
          "No task / coordination",
        ],
        ...(agent.task
          ? [
              [
                "Task report",
                agent.taskStatus
                  ? (progressLabels[agent.taskStatus] ?? agent.taskStatus)
                  : null,
                "No report",
              ],
              [
                "Accepted commit",
                agent.acceptedCommit
                  ? el("span", agent.acceptedCommit, "mono")
                  : null,
                "None recorded for this task",
              ],
            ]
          : []),
        ["Last start", agent.startedAt ? timeEl(agent.startedAt) : null],
        ...(agent.status === "running" && !agent.finishedAt
          ? []
          : [
              [
                "Last finish",
                agent.finishedAt ? timeEl(agent.finishedAt) : null,
              ],
            ]),
        // The badge says that it runs, and the notice above why it is queued.
        ...(agent.status === "running" || agent.queued
          ? []
          : [["Next run", scheduleText(agent)]]),
        ...(others.length ? [["Also assigned", assignments]] : []),
      ]),
      ...(agent.assignments?.length
        ? []
        : [el("p", "No open assignments.", "note")]),
    ),
    section(
      "Limits and recorded usage",
      fields([
        ["Runs in last hour", formatCount(usage.runsLastHour), "unknown"],
        ...[
          ["Most per hour", runs, "runs"],
          ["Longest run", minutes, "minutes"],
        ]
          .filter(([, value]) => value !== null)
          .map(([label, value, unit]) => [label, `${value} ${unit}`]),
        ...(agent.scheduling?.nextEligibleAt
          ? [["Next free run", timeEl(agent.scheduling.nextEligibleAt)]]
          : []),
        ["Input tokens", formatCount(usage.inputTokens), "unknown"],
        ["Output tokens", formatCount(usage.outputTokens), "unknown"],
      ]),
      el(
        "p",
        `${runs || minutes ? "Limits are those of the installed configuration. " : ""}Tokens are counted for this session; they are not billing totals.`,
        "note",
      ),
    ),
    section(
      "Identity",
      fields([
        [
          "Model",
          pairCell(
            "Model",
            agent.configuredModel,
            agent.observedModel,
            "model",
          ),
        ],
        [
          "Harness",
          pairCell(
            "Harness",
            agent.configuredHarness,
            agent.observedHarness,
            "harness",
          ),
        ],
        ["Worktree", mono(agent.worktree), "No run recorded"],
        ["Branch", mono(agent.branch), "Unknown"],
        ["Native session", mono(agent.sessionId)],
      ]),
    ),
    section(
      "Process",
      fields([
        ["PID", agent.pid, "unknown"],
        ["Liveness", alive],
        ["Reported status", agent.reportedProcessStatus, "none"],
        [
          "Last exit",
          agent.lastExit
            ? agent.lastExit.signal
              ? `Ended by ${agent.lastExit.signal}`
              : `Exit code ${agent.lastExit.code}`
            : null,
        ],
        ...(["paused", "stale"].includes(agent.status)
          ? []
          : [["Reason", agent.reason]]),
        ["Scheduler code", mono(agent.scheduling?.code), "Unknown"],
        ...(agent.scheduling?.position
          ? [["Queue position", agent.scheduling.position]]
          : []),
        [
          "Supervisor heartbeat",
          agent.heartbeatAt
            ? heartbeatNode(timeEl(agent.heartbeatAt), "checkedAt")
            : null,
        ],
      ]),
    ),
  );
}
