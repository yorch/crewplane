import type { RecordState } from "../../contracts.ts";
import type { Control } from "../control-policy.ts";
import type { Supervisor } from "./context.ts";
import { bumpLane } from "./state.ts";

/** What to signal for a run: its process group, or the child itself on Windows. */
export const groupTarget = (record: {
  pid?: number;
  processGroupId?: number;
}) => {
  const pid = record.processGroupId ?? record.pid;
  if (!pid) return undefined;
  return process.platform === "win32" ? (record.pid ?? pid) : -pid;
};

export const clearCancelTimer = ({ cancelTimers }: Supervisor, key: string) => {
  const timer = cancelTimers.get(key);
  if (timer) clearTimeout(timer);
  cancelTimers.delete(key);
};

/** Signals a run's processes; one that is already gone is not an error. */
export const signalGroup = (record: RecordState, name: NodeJS.Signals) => {
  const target = groupTarget(record);
  if (target === undefined) return;
  try {
    process.kill(target, name);
  } catch {
    /* the run's cleanup verifies the group and retains it when unverified */
  }
};

// Escalate to SIGKILL only if the same child/run is still active after the grace period.
const armCancelKill = (
  { cancelTimers, children, options }: Supervisor,
  record: RecordState,
) => {
  // A repeated request must not postpone an escalation already under way.
  if (cancelTimers.has(record.key)) return;
  const child = children.get(record.key);
  const runId = record.runId;
  const armedTarget = groupTarget(record);
  cancelTimers.set(
    record.key,
    setTimeout(() => {
      cancelTimers.delete(record.key);
      if (
        children.get(record.key) === child &&
        record.runId === runId &&
        groupTarget(record) === armedTarget
      )
        signalGroup(record, "SIGKILL");
    }, options.cleanupGraceMs ?? 1000),
  );
};

/** The runs a cancel command means. */
export const cancelTargets = (c: Control) => (record: RecordState) =>
  !!c.all || (c.lane === record.lane && c.run === record.runId);

/** TERM, then KILL, every live run of this supervisor that matches; how many. */
export const cancelRuns = (
  ctx: Supervisor,
  matches: (record: RecordState) => boolean,
) => {
  const { state, children } = ctx;
  const active = Object.values(state.records).filter(
    (record) =>
      record.status === "running" &&
      !record.finishedAt &&
      children.has(record.key) &&
      matches(record),
  );
  for (const record of active) {
    if (!record.cancelRequested) {
      record.cancelRequested = true;
      bumpLane(state, record.lane);
    }
    signalGroup(record, "SIGTERM");
    armCancelKill(ctx, record);
  }
  return active.length;
};
