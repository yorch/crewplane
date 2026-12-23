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
import { taskLink } from "./links.js";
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
  row.append(
    cell("Agent", name),
    cell("Process", processBadge(agent)),
    cell("Task progress", reportBadge(agent)),
    cell(
      "Task",
      agent.task
        ? taskLink(agent.task, "mono")
        : el("span", "None", "is-unknown"),
    ),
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
    `Supervisor ${headless?.state ?? "unknown"}`,
    ...[
      ["concurrent agents", budgets?.maxParallel],
      ["runs/agent/hour", budgets?.maxRunsPerHour],
    ]
      .filter(([, value]) => formatCount(value ?? null) !== null)
      .map(([label, value]) => `${formatCount(value)} ${label}`),
  ].join(" · ");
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
  const usage = agent.usage ?? {};
  const assignments = el("ul", undefined, "link-list");
  for (const assignment of agent.assignments ?? []) {
    const row = el("li");
    row.append(
      taskLink(assignment.task, "mono"),
      ` · ${progressLabels[assignment.state] ?? assignment.state}`,
    );
    assignments.append(row);
  }
  const header = el("div", undefined, "detail-header");
  const tags = el("div", undefined, "detail-tags");
  tags.append(processBadge(agent), reportBadge(agent));
  header.append(tags, detailHeading(agent.lane, "agent-detail-title"));
  const callout = attentionCallout(agent);
  pane.replaceChildren(
    closeLink(closeHref, "Close agent details"),
    header,
    ...(callout ? [callout] : []),
    section("Quick links", links),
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
      "Current task",
      fields([
        [
          "Task",
          agent.task ? taskLink(agent.task, "mono") : null,
          "No task / coordination",
        ],
        [
          "Task report",
          agent.taskStatus
            ? (progressLabels[agent.taskStatus] ?? agent.taskStatus)
            : null,
          "No report",
        ],
        [
          "Verified acceptance",
          agent.acceptedCommit,
          "None recorded for this task",
        ],
      ]),
      agent.assignments?.length
        ? assignments
        : el("p", "No open assignments.", "note"),
    ),
    section(
      "Model & harness",
      pairCell("Model", agent.configuredModel, agent.observedModel, "model"),
      pairCell(
        "Harness",
        agent.configuredHarness,
        agent.observedHarness,
        "harness",
      ),
      el("p", agent.harness, "note"),
    ),
    section(
      "Process",
      fields([
        ["PID", agent.pid, "unknown"],
        ["Liveness", alive],
        ["Reported status", agent.reportedProcessStatus, "none"],
        ["Last start", agent.startedAt ? timeEl(agent.startedAt) : null],
        ["Last finish", agent.finishedAt ? timeEl(agent.finishedAt) : null],
        [
          "Last exit",
          agent.lastExit
            ? agent.lastExit.signal
              ? `Ended by ${agent.lastExit.signal}`
              : `Exit code ${agent.lastExit.code}`
            : null,
        ],
        [
          "Supervisor heartbeat",
          agent.heartbeatAt
            ? heartbeatNode(timeEl(agent.heartbeatAt), "checkedAt")
            : null,
        ],
        ...(["paused", "stale"].includes(agent.status)
          ? []
          : [["Reason", agent.reason]]),
      ]),
    ),
    section(
      "Scheduling",
      el("p", scheduleText(agent)),
      fields([
        ["Queue position", agent.scheduling?.position],
        [
          "Next slot",
          agent.scheduling?.nextEligibleAt
            ? timeEl(agent.scheduling.nextEligibleAt)
            : null,
        ],
        ["Code", agent.scheduling?.code, "Unknown"],
      ]),
    ),
    section(
      "Workspace",
      fields([
        ["Worktree", agent.worktree, "No run recorded"],
        ["Branch", agent.branch, "Unknown"],
        ["Native session", agent.sessionId],
      ]),
    ),
    section(
      "Recorded usage (this session)",
      fields([
        ["Input tokens", formatCount(usage.inputTokens), "unknown"],
        ["Output tokens", formatCount(usage.outputTokens), "unknown"],
        ["Runs in last hour", formatCount(usage.runsLastHour), "unknown"],
      ]),
      el("p", "Retained counters; these are not billing totals.", "note"),
    ),
  );
}
