import type { Config, Lane, RecordState, State } from "../contracts.ts";
import { sha256Hex } from "../hash.ts";
import { coordinatorOf } from "../project.ts";
import type { ScheduleReason } from "./fair-scheduler.ts";
import { isAdvisoryRun } from "./harness.ts";

export interface LoadedScheduling {
  fingerprint: string;
  allowedTasks: string[];
  enabledLanes: Lane[];
  maxParallel: number;
  maxRunsPerHour?: number;
  maxRunMinutes?: number;
  intervalSeconds?: number;
}
export const schedulingFingerprint = (config: Config) =>
  sha256Hex(
    JSON.stringify(
      { ...config, allowedTasks: [...new Set(config.allowedTasks)].sort() },
      (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
            )
          : value,
    ),
  );
export function loadedScheduling(config: Config): LoadedScheduling {
  return {
    fingerprint: schedulingFingerprint(config),
    allowedTasks: [...config.allowedTasks],
    enabledLanes: Object.entries(config.lanes)
      .filter(([, v]) => v.enabled)
      .map(([lane]) => lane as Lane),
    maxParallel: config.maxParallel,
    maxRunsPerHour: config.maxRunsPerHour,
    maxRunMinutes: config.maxRunMinutes,
    intervalSeconds: config.intervalSeconds,
  };
}
/** One label per reason that keeps a task waiting; null means it is not waiting. */
const labels: Record<ScheduleReason, string | null> = {
  ELIGIBLE: null,
  SELECTED: null,
  RATE_LIMITED: "Hourly run budget exhausted",
  SCHEDULE_INPUT_OVERFLOW:
    "Scheduling window exceeded; task remains blocked with dependencies preserved",
  INVALID_SCHEDULING_METADATA:
    "Scheduling metadata is invalid; the coordinator must publish it again",
  INVALID_TASK_STATUS:
    "The task's status record is invalid; its owner must report the state again with agents status",
  DEPENDENCY_WAITING: "Waiting for explicit task dependencies",
  DEPENDENCY_CYCLE: "Dependency cycle requires coordinator correction",
  DEPENDENCY_MISSING: "Waiting for a dependency that is not assigned yet",
  REVISION_PENDING: "Required author correction takes precedence",
  COORDINATOR_RESERVED: "Waiting for capacity reserved for coordination",
  CAPACITY: "Waiting for model capacity",
  LANE_SELECTED: "Its agent does another task first",
  LANE_ACTIVE: "Its agent is running something else",
  LANE_HELD: "Its agent is on hold",
  LANE_DISABLED: "Its agent is disabled in the loaded configuration",
  FAILURE_PAUSED:
    "Its agent is paused by another task's run; retry or resolve that run first",
  UNAUTHORIZED: "Task excluded by loaded allowlist",
  PHASE_DISALLOWED: "Task phase is not allowed yet",
  OWNERSHIP_INVALID: "Task needs a safe checkpoint or ownership correction",
  PATH_OVERLAP:
    "Declared paths overlap work that is running or whose process ownership is not released",
  BASE_UNACCEPTED: "Assignment base is not accepted",
  CONFIG_NOT_LOADED: "Supervisor configuration is not loaded",
  TASK_MISSING: "Task record is missing from the scheduling window",
  TASK_FROZEN: "Submission is frozen pending disposition",
  RESUME_NOT_BLOCKED: "Task is no longer blocked; nothing to resume",
  REVISION_NOT_READY: "Correction needs a frozen ready submission",
  REVIEW_PIN_INVALID:
    "The review is pinned to a commit that is not the current submission",
};
/** The checks after the queue lookup say more about these; the label is the fallback. */
const explainedBelow = new Set<ScheduleReason>([
  "UNAUTHORIZED",
  "LANE_DISABLED",
  "LANE_HELD",
  "LANE_ACTIVE",
]);
/**
 * Whether an agent may run the task: listed by what the running supervisor
 * loaded or by the configuration on disk. Null when neither is known.
 */
export function taskAllowed(
  id: string,
  state: State | null,
  config: Config | null,
): boolean | null {
  const lists = [
    state?.running ? state.scheduling?.allowedTasks : undefined,
    config?.allowedTasks,
  ].filter((list) => Array.isArray(list));
  return lists.length ? lists.some((list) => list.includes(id)) : null;
}
/** Tasks assigned to an enabled agent that will never run as things stand. */
export const notAllowedNotice = (ids: string[]) =>
  `${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} not in allowedTasks, so no agent will run ${ids.length === 1 ? "it" : "them"}. To allow ${ids.length === 1 ? "it" : "them"}, stop the supervisor and rerun \`crewplane setup\` (it offers the task cards it finds) or, if you keep your own configuration file, add ${ids.length === 1 ? "it" : "them"} to allowedTasks there and run \`crewplane configure --file PATH\`. Then start again.`;
export interface SchedulingTask {
  id: string;
  owner: string;
  state: string;
  live?: {
    assignment?: { id?: string; at?: string };
    accepted?: unknown;
    status?: { checkpointed?: boolean } | null;
  } | null;
}
type Reason = { code: string; label: string };
/** Whether the record is this assignment's, not an earlier one of the same task. */
function currentRecord(task: SchedulingTask, record: RecordState) {
  if (record.lane !== task.owner || record.task !== task.id) return false;
  const prefix = `${task.owner}:${task.id}:`;
  const assignment = task.live?.assignment;
  const id = assignment?.id ?? assignment?.at;
  return (
    !id ||
    typeof record.key !== "string" ||
    !record.key.startsWith(prefix) ||
    record.key.startsWith(prefix + id)
  );
}
/**
 * What stopped the task's agent until somebody acts, or null. It stays true
 * while the supervisor is stopped, so it is said before that.
 */
function agentStopped(task: SchedulingTask, state: State): Reason | null {
  const { owner } = task;
  const records = Object.values(state.records).filter((r) =>
    currentRecord(task, r),
  );
  if (records.some((r) => r.status === "running")) return null;
  const paused = records.filter((r) => r.status === "paused");
  const decision = paused.find((r) => r.pauseKind === "decision");
  if (decision)
    return {
      code: "agent-decision",
      label: `${owner} stopped and waits for your decision`,
    };
  const stopped = paused.find((r) => r.pauseKind !== "operator");
  if (stopped)
    return stopped.pauseKind === "no-progress"
      ? {
          code: "agent-no-progress",
          label: `${owner} stopped: its runs made no progress. It starts again after a retry`,
        }
      : stopped.runId && stopped.cancelledRun === stopped.runId
        ? {
            code: "agent-cancelled",
            label: `The run of ${owner} was cancelled. It starts again after a retry`,
          }
        : {
            code: "agent-failed",
            label: `${owner} stopped after a failure. It starts again after a retry`,
          };
  return null;
}
/** Why the agent may not start although nothing is wrong with it, or null. */
function agentHeld(task: SchedulingTask, state: State): Reason | null {
  const { owner } = task;
  const records = Object.values(state.records).filter((r) =>
    currentRecord(task, r),
  );
  if (records.some((r) => r.status === "running")) return null;
  if (state.instanceHeld === true)
    return {
      code: "paused",
      label: "All agents are on hold; nothing starts until the hold is lifted",
    };
  if (
    state.held.includes(owner as Lane) ||
    records.some((r) => r.status === "paused")
  )
    return {
      code: "paused",
      label: `${owner} is on hold; it starts nothing until the hold is lifted`,
    };
  return null;
}
/** A no-tools reviewer whose findings on the submission wait for the operator. */
const findingsWaiting = (task: SchedulingTask, state: State | null) =>
  Object.values(state?.records ?? {}).find(
    (r) =>
      r.task === task.id &&
      r.status === "paused" &&
      r.pauseKind === "decision" &&
      isAdvisoryRun(r),
  );
export function schedulingReason(
  task: SchedulingTask,
  state: State | null,
  config: Config | null,
  now = Date.now(),
) {
  const result = (code: string, label: string) => ({ code, label });
  if (task.state === "cancelled")
    return result("cancelled", "The task card says this work was cancelled");
  if (task.state === "completed" && !task.live?.accepted)
    return result(
      "finished",
      "The task card says it is finished; no accepted work is recorded",
    );
  if (task.state === "completed")
    return result("accepted", "Accepted task slice; not a process observation");
  if (task.state === "review") {
    const findings = findingsWaiting(task, state);
    return result(
      "coordinator-disposition",
      `Submitted. ${coordinatorOf(config)} must now check it, merge it and accept it${findings ? `. The review findings of ${findings.lane} wait for your decision` : ""}`,
    );
  }
  if (task.state === "todo" && !task.live)
    return result("unassigned", "Not assigned yet, so no agent works on it");
  const stopped = state && agentStopped(task, state);
  if (stopped) return stopped;
  if (task.state === "blocked" && task.live?.status?.checkpointed)
    return result(
      "checkpointed",
      "Owner saved a checkpoint and stopped; see its handoff note",
    );
  if (task.state === "blocked")
    return result(
      "dependency-blocked",
      "Owner explicitly reported blocked; see its task update",
    );
  if (config && task.owner === coordinatorOf(config))
    return result(
      "coordinator-owned",
      "The coordinator does this task itself; the supervisor starts no separate run for it",
    );
  const held = state && agentHeld(task, state);
  if (held) return held;
  if (state && !state.running)
    return result(
      "draining",
      "The supervisor is not running, so no agent works on this",
    );
  const freshness = Math.max(
    45000,
    (state?.scheduling?.intervalSeconds ?? 0) * 3000,
  );
  if (
    !state ||
    !Number.isFinite(Date.parse(state.checkedAt)) ||
    now - Date.parse(state.checkedAt) > freshness
  )
    return result(
      "unknown",
      state
        ? "The supervisor has stopped reporting, so what the agent does is unknown"
        : "No supervisor state can be read, so what the agent does is unknown",
    );
  if (state.draining)
    return result(
      "draining",
      "The supervisor is stopping; it starts nothing more",
    );
  const queue = state.queue;
  let observed: ReturnType<typeof result> | null = null;
  const entry = queue?.queue.find((entry) => entry.taskId === task.id);
  if (
    entry &&
    queue &&
    Date.parse(state.checkedAt) >= queue.evaluatedAt &&
    now - queue.evaluatedAt < freshness
  ) {
    // state.json may come from another release, so an unknown reason has no label.
    const label = Object.hasOwn(labels, entry.reason)
      ? labels[entry.reason]
      : null;
    if (label) {
      observed = result(entry.reason.toLowerCase().replaceAll("_", "-"), label);
      if (!explainedBelow.has(entry.reason)) return observed;
    }
  }
  const records = Object.values(state.records).filter(
    (r) => r.lane === task.owner,
  );
  const current = records.find((r) => r.status === "running");
  if (current?.task === task.id)
    return result(
      "scheduled",
      "Native process reported running; productive work is not inferred",
    );
  const loaded = state.scheduling;
  if (!loaded)
    return result(
      "unknown",
      "Loaded scheduling configuration not recorded; on-disk config is not proof of reload",
    );
  const changed = config
    ? schedulingFingerprint(config) !== loaded.fingerprint
    : false;
  if (!loaded.allowedTasks.includes(task.id))
    return result(
      changed && config?.allowedTasks.includes(task.id)
        ? "reload-required"
        : "unsupported",
      changed && config?.allowedTasks.includes(task.id)
        ? "Task configured on disk but not loaded; safe supervisor reload required"
        : "Task excluded by loaded allowlist",
    );
  if (!loaded.enabledLanes.includes(task.owner as Lane))
    return result(
      changed && config?.lanes[task.owner as Lane]?.enabled
        ? "reload-required"
        : "disabled",
      changed && config?.lanes[task.owner as Lane]?.enabled
        ? "Its agent is enabled on disk but not loaded; safe supervisor reload required"
        : "Its agent is disabled in the loaded configuration",
    );
  if (current)
    return result("lane-busy", "Its agent is running something else");
  if (
    Number.isFinite(loaded.maxParallel) &&
    Object.values(state.records).filter((r) => r.status === "running").length >=
      loaded.maxParallel
  )
    return result(
      "waiting-capacity",
      `Waiting for one of ${loaded.maxParallel} total model slots`,
    );
  return (
    observed ??
    result(
      "queued",
      "Queued for supervisor scheduling/setup; task progress is reported separately",
    )
  );
}
