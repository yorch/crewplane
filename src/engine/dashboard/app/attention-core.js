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
