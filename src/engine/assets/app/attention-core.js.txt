// What the overview may claim from a `crewplane monitor` snapshot. Pure.

// The page lists these itself, from the live board.
const LISTED_LIVE = new Set([
  "blocked",
  "review",
  "needs-answer",
  "overdue-answer",
]);

/**
 * The monitor alerts worth showing as current: only from a monitor that is
 * running and reading the board, never what the page already lists, and not
 * what the live board shows to be over since the last check.
 */
export function currentMonitorAlerts(monitor, tasks) {
  if (monitor?.state !== "running") return [];
  return (monitor.alerts ?? []).filter((alert) => {
    if (LISTED_LIVE.has(alert.kind)) return false;
    if (!alert.task) return true;
    const live = tasks.find((task) => task.id === alert.task)?.live;
    if (!live || live.accepted) return false;
    if (alert.kind === "unclaimed") return !live.claim;
    if (alert.kind === "stale")
      return !["ready", "blocked"].includes(live.status?.state);
    return true;
  });
}

/**
 * Assigned tasks that an enabled agent owns but the allowlist keeps from
 * running. A task owned by someone Crewplane does not run is no mistake.
 */
export function tasksNotAllowed(tasks, lanes) {
  const enabled = new Set(
    (lanes ?? []).filter((lane) => lane.enabled).map((lane) => lane.lane),
  );
  return tasks.filter(
    (task) =>
      task.allowed === false &&
      ["assigned", "working", "blocked"].includes(task.state) &&
      task.live &&
      enabled.has(task.live.assignment?.owner),
  );
}

/** An agent on hold whose current run is not over yet. */
export const holdPending = (agent) =>
  agent.held === true && ["running", "stale"].includes(agent.status);

/** A blocked task whose owner saved a checkpoint instead of reporting a block. */
export const isCheckpointed = (task) =>
  task?.state === "blocked" && task.live?.status?.checkpointed === true;

/** An agent that would be free to run but has used up its hourly runs. */
export const atHourlyLimit = (agent) =>
  agent.status === "idle" && agent.scheduling?.code === "RATE_LIMITED";

/** The run that goes on without a supervisor for this agent, or undefined. */
export const unsupervisedRun = (headless, lane) =>
  (headless?.unsupervisedRuns ?? []).find((run) => run.lane === lane);

/**
 * Agent processes that are alive, each counted once however it is known: from
 * the supervisor's record or, when that supervisor is gone, from the list of
 * runs it left. `count` is null when nothing can be said, never a zero.
 */
export function runningProcesses(headless) {
  const lanes = headless?.lanes ?? [];
  const unsupervised = new Set(
    (headless?.unsupervisedRuns ?? []).map((run) => run.pid),
  );
  const recorded = new Set(
    lanes
      .filter((lane) => lane.processAlive === true && Number(lane.pid) > 0)
      .map((lane) => lane.pid),
  );
  const unknown = lanes.filter(
    (lane) =>
      lane.reportedProcessStatus === "running" &&
      typeof lane.processAlive !== "boolean" &&
      !unsupervised.has(lane.pid) &&
      !unsupervisedRun(headless, lane.lane),
  ).length;
  const alive = new Set([...recorded, ...unsupervised]).size;
  const reporting = ["running", "draining"].includes(headless?.state);
  return {
    count:
      !alive && (unknown || !headless || headless.state === "unavailable")
        ? null
        : alive,
    unsupervised: unsupervised.size,
    // Alive, but the supervisor that should watch it has stopped reporting.
    unreported: reporting
      ? 0
      : [...recorded].filter((pid) => !unsupervised.has(pid)).length,
    unknown,
  };
}

/** What the count of running processes leaves out or cannot vouch for. */
export function runningNote({ unsupervised, unreported, unknown }) {
  return [
    unsupervised ? `${unsupervised} unsupervised` : "",
    unreported ? `${unreported} not reported by the supervisor` : "",
    unknown ? `${unknown} cannot be checked` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** A stale agent in words: what its process does now and what follows from it. */
export function staleText(lane) {
  const pid = lane.pid ? ` (PID ${lane.pid})` : "";
  if (lane.processAlive === true)
    return {
      title: `${lane.lane} is still running${pid}, but the supervisor is not reporting`,
      note: "Nothing enforces its time limit until the supervisor reports again. System shows what to do.",
    };
  if (lane.processAlive === false)
    return {
      title: `${lane.lane} process is stale`,
      note: `Its process${pid} has ended, but the supervisor has not recorded how.`,
    };
  return {
    title: `${lane.lane} may still be running${pid}`,
    note: "Its process cannot be checked from here.",
  };
}
