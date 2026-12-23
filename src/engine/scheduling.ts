import type { Config, Lane, State } from "../contracts.ts";
import { sha256Hex } from "../hash.ts";
import { coordinatorOf } from "../project.ts";
import type { ScheduleReason } from "./fair-scheduler.ts";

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
  LANE_SELECTED: "Another task in this lane was selected",
  LANE_ACTIVE: "Lane has another recorded native task/control run",
  LANE_HELD: "Lane is explicitly held",
  LANE_DISABLED: "Lane disabled in loaded configuration",
  FAILURE_PAUSED:
    "Lane is paused by another task's run; retry or resolve that run first",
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
  REVIEW_PIN_INVALID: "Review SHA is not the current frozen submission",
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
    accepted?: unknown;
    status?: { checkpointed?: boolean } | null;
  } | null;
}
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
  if (task.state === "review")
    return result(
      "coordinator-disposition",
      "Submitted; coordinator review/integration disposition is pending",
    );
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
  const freshness = Math.max(
    45000,
    (state?.scheduling?.intervalSeconds ?? 0) * 3000,
  );
  if (
    !state ||
    !Number.isFinite(Date.parse(state.checkedAt)) ||
    now - Date.parse(state.checkedAt) > freshness
  )
    return result("unknown", "Scheduling observation unavailable or stale");
  if (state.draining || !state.running)
    return result("draining", "Supervisor is draining or stopped");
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
  if (
    state.held.includes(task.owner as Lane) ||
    records.some((r) => r.task === task.id && r.status === "paused")
  )
    return result("paused", "Lane/task is explicitly held or paused");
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
        ? "Lane enabled on disk but not loaded; safe supervisor reload required"
        : "Lane disabled in loaded configuration",
    );
  if (current)
    return result(
      "lane-busy",
      "Lane has another recorded native task/control run",
    );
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
