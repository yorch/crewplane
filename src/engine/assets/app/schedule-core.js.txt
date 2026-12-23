// Why an agent runs or does not run now, in plain words. Pure.

const texts = {
  STOPPED: "The supervisor is not running, so nothing starts.",
  LANE_HELD: "It is on hold. Nothing starts until the hold is lifted.",
  DECISION_PAUSED: "It waits for your decision.",
  NO_PROGRESS_PAUSED:
    "Its last runs made no progress. It starts again after a retry.",
  FAILURE_PAUSED:
    "It stopped after a failed run. It starts again after a retry.",
  RATE_LIMITED: "It has used its runs for this hour.",
  NO_PENDING_EVENT:
    "Nothing is waiting for it. It starts when it gets work, an answer or a note.",
  ELIGIBLE: "It can start and is next in line.",
  SELECTED: "It was chosen to start now.",
  CAPACITY:
    "Every run slot is in use. It starts when another agent's run ends.",
  COORDINATOR_RESERVED:
    "One run slot is kept for the coordinator and the others are in use. It starts when another agent's run ends.",
  LANE_SELECTED: "Another of its tasks goes first.",
  LANE_ACTIVE: "It is working on another run. The next one starts after it.",
  LANE_DISABLED: "It is disabled in the configuration, so it does not start.",
  SCHEDULE_INPUT_OVERFLOW:
    "There is more work than the supervisor can order at once, so this has to wait.",
  INVALID_SCHEDULING_METADATA:
    "The scheduling details of its task are invalid. The coordinator must publish them again.",
  INVALID_TASK_STATUS:
    "The status record of its task is invalid. Its owner must report the state again.",
  DEPENDENCY_WAITING: "Its task waits for other tasks.",
  DEPENDENCY_CYCLE:
    "Its task and others wait for each other. The coordinator must correct that.",
  DEPENDENCY_MISSING: "Its task waits for one that is not assigned yet.",
  REVISION_PENDING: "A correction that its author has to make goes first.",
  UNAUTHORIZED: "Its task is not in allowedTasks, so it does not start.",
  PHASE_DISALLOWED: "The phase of its task is not allowed yet.",
  OWNERSHIP_INVALID:
    "Its task needs a saved checkpoint or a correction of who owns it.",
  PATH_OVERLAP: "Its task changes files that other running work changes, too.",
  BASE_UNACCEPTED: "The commit its task starts from is not accepted yet.",
  CONFIG_NOT_LOADED: "The supervisor has not loaded its configuration.",
  TASK_MISSING: "The record of its task cannot be found.",
  TASK_FROZEN: "Its work was submitted and waits for the coordinator.",
  RESUME_NOT_BLOCKED: "Its task is no longer blocked, so nothing is to resume.",
  REVISION_NOT_READY: "A correction needs a submission first.",
  REVIEW_PIN_INVALID:
    "The commit it was asked to review is not the current submission.",
};
const WAITING = new Set([
  "ELIGIBLE",
  "SELECTED",
  "CAPACITY",
  "COORDINATOR_RESERVED",
  "LANE_SELECTED",
]);

/** Ready to start, and only waiting for its turn: not idle. */
export const isQueued = (headless, lane) =>
  headless?.state === "running" &&
  lane.status === "idle" &&
  WAITING.has(lane.scheduling?.code);

/** One sentence for the agent's scheduling code; never the code alone. */
export function scheduleText(lane) {
  if (lane.unsupervised)
    return "No supervisor is running, so nothing starts for it.";
  if (lane.status === "running") return "It is running now.";
  const code = lane.scheduling?.code;
  if (!code) return "No scheduling information was recorded.";
  if (code === "FAILURE_PAUSED" && lane.cancelled)
    return "Its last run was cancelled. It starts again after a retry.";
  return Object.hasOwn(texts, code)
    ? texts[code]
    : `The supervisor gave a reason this page does not know: ${code}`;
}
