export const stateLabels = {
  todo: "To do",
  assigned: "Assigned",
  working: "In progress",
  blocked: "Blocked",
  review: "Awaiting review",
  completed: "Completed",
  cancelled: "Cancelled",
};
export const stateTones = {
  todo: "neutral",
  assigned: "neutral",
  working: "info",
  blocked: "danger",
  review: "warning",
  completed: "success",
  cancelled: "neutral",
};
export const STATE_GROUPS = {
  active: ["working", "assigned"],
  attention: ["blocked", "review"],
};
export const BOARD_COLUMNS = [
  ["To do", ["todo"]],
  ["Assigned", ["assigned"]],
  ["In progress", ["working", "blocked"]],
  ["Awaiting review", ["review"]],
  ["Completed", ["completed"]],
  // Shown only when there is one.
  ["Cancelled", ["cancelled"]],
];
export const processLabels = {
  running: "Running",
  stale: "Stale",
  paused: "Paused",
  idle: "Idle",
  standby: "Standby",
};
export const processTones = {
  running: "success",
  stale: "danger",
  paused: "warning",
  idle: "neutral",
  standby: "neutral",
};
export const PROCESS_ORDER = ["stale", "paused", "running", "idle", "standby"];
export const progressLabels = {
  working: "In progress",
  ready: "Awaiting review",
  blocked: "Blocked",
  assigned: "Assigned",
  accepted: "Accepted",
};
export const progressTones = {
  working: "info",
  ready: "warning",
  blocked: "danger",
  assigned: "neutral",
  accepted: "success",
};
export const healthTones = {
  running: "success",
  observing: "success",
  current: "success",
  draining: "warning",
  alert: "danger",
  stale: "danger",
  error: "danger",
  stopped: "neutral",
  "not-started": "neutral",
  unavailable: "unknown",
  unknown: "unknown",
};

const watchdogText = {
  "supervisor-dead": "The supervisor process has ended unexpectedly",
  "supervisor-stale": "The supervisor has stopped reporting",
  "supervisor-unknown": "The supervisor process cannot be checked",
  "heartbeat-unknown": "The supervisor has not reported yet",
  "config-mismatch": "The supervisor runs an older configuration",
  "steering-stalled": "The coordinator has not handled waiting messages",
  "coordinator-long-turn": "The coordinator's run is taking unusually long",
  "pause-failure": "An agent is paused after a failure",
  "pause-unknown": "An agent is paused for an unknown reason",
  "operation-stalled": "A supervisor operation is not finishing",
  "orphan-or-unknown-child": "An agent process may be running unsupervised",
  "task-failed": "A task's run failed",
  "review-stalled": "A review is not progressing",
  "eligible-stalled": "Work that could start is not starting",
};
/** What a watchdog code means, with the code itself for looking it up. */
export const watchdogMessage = (code) =>
  Object.hasOwn(watchdogText, code)
    ? `${watchdogText[code]} (${code})`
    : `The watchdog reported ${code}`;

/** A card without a phase is parsed as "unphased"; that is not a phase's name. */
export const phaseLabel = (phase) =>
  phase === "unphased" ? "No phase" : `Phase ${phase}`;
