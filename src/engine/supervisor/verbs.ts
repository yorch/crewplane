import type {
  ControlLogEntry,
  Lane,
  RecordState,
  State,
} from "../../contracts.ts";
import { coordinatorOf } from "../../project.ts";
import { cleanupNotice, cleanupsStillAlive } from "../../run-ownership.ts";
import {
  type Control,
  type ControlAction,
  maxNotes,
  operatorNote,
  recoveryTarget,
} from "../control-policy.ts";
import { harnessName, isAdvisoryRun } from "../harness.ts";
import { isWatchdogNote } from "../watchdog/policy.ts";
import type { Board, Supervisor } from "./context.ts";
import { boundNotes, undeliverable } from "./notes.ts";
import { cancelRuns, cancelTargets } from "./processes.ts";
import { bumpLane, transition, unverified } from "./state.ts";

export interface Result {
  outcome: ControlLogEntry["outcome"];
  code: string;
  /** For an applied answer: the record as it was asked, for the decision history. */
  asked?: Asked;
}
export type Asked = Pick<RecordState, "summary" | "runId" | "harness">;
/** One command that is current, with what it is about. */
interface Order {
  ctx: Supervisor;
  c: Control;
  at: string;
  /** The lane it names, when that lane exists. */
  lane: Lane | undefined;
  /** The records of the lane it names. */
  laneRecords: RecordState[];
  /** False when an intentional stop stands against it. */
  allowed: boolean;
  /** Read for an answer to a decision; absent when the board is unreadable. */
  board: Board | undefined;
}
const applied = (code: string): Result => ({ outcome: "applied", code });
const noop = (code: string): Result => ({ outcome: "noop", code });
const refused = (code: string): Result => ({ outcome: "refused", code });
const invalid = (code: string): Result => ({ outcome: "invalid", code });

/**
 * Every verb's one handler. Each changes the state in one synchronous step, so
 * that the caller can persist the effect together with its outcome.
 */
const verbs: Record<ControlAction, (order: Order) => Result> = {
  pause,
  resume,
  stop,
  rollout,
  cancel,
  retry,
  resolve,
  nudge,
};

export function perform(
  ctx: Supervisor,
  c: Control,
  at: string,
  allowed: boolean,
  board?: Board,
): Result {
  const { state } = ctx;
  if (
    c.expectRev !== undefined &&
    c.lane &&
    c.expectRev !== (state.laneRev?.[c.lane] ?? 0)
  )
    return { outcome: "stale", code: "STALE_REVISION" };
  if (c.action === "invalid") return invalid("INVALID");
  const laneRecords = c.lane
    ? Object.values(state.records).filter((r) => r.lane === c.lane)
    : [];
  const known =
    !!c.lane &&
    (Object.hasOwn(ctx.config.lanes, c.lane) ||
      laneRecords.length > 0 ||
      state.held.includes(c.lane));
  const lane = known ? c.lane : undefined;
  return verbs[c.action]({ ctx, c, at, lane, laneRecords, allowed, board });
}

const queueNote = (
  state: State,
  to: Lane,
  at: string,
  text: string,
  task?: string,
) => {
  state.noticeQueuedAt ??= {};
  state.noticeQueuedAt[to] ??= at;
  boundNotes(state, to, [
    ...(state.notices[to] ?? []),
    operatorNote(text, task),
  ]);
};
/** Lets a record run again; whether anything the revision pins changed. */
const release = (state: State, record: RecordState) => {
  const changed = transition(state, record, "idle", null, false);
  record.noProgress = 0;
  delete record.cancelledRun;
  return changed;
};
const held = (record: RecordState) =>
  record.pauseKind === "operator" || record.reason === "Operator hold";
const owned = (record: RecordState) =>
  record.status === "running" || !!record.pid || !!record.processGroupId;
const retained = (record: RecordState) =>
  owned(record) || !!record.cleanupUnverified;

function pause({ ctx: { state }, c, lane }: Order) {
  if (c.all) {
    state.instanceHeld = true;
    return applied("HELD");
  }
  if (!lane) return invalid("UNKNOWN_TARGET");
  if (state.held.includes(lane)) return noop("ALREADY_HELD");
  state.held.push(lane);
  bumpLane(state, lane);
  return applied("HELD");
}

function resume({ ctx: { state }, c, lane, laneRecords }: Order) {
  if (c.all) {
    state.instanceHeld = false;
    for (const record of Object.values(state.records))
      if (held(record) && release(state, record)) bumpLane(state, record.lane);
    return applied("RELEASED");
  }
  if (!lane) return invalid("UNKNOWN_TARGET");
  const wasHeld = state.held.includes(lane);
  state.held = state.held.filter((l) => l !== lane);
  let moved = wasHeld;
  for (const record of laneRecords)
    if (held(record) && release(state, record)) moved = true;
  if (moved) bumpLane(state, lane);
  return wasHeld || laneRecords.length ? applied("RELEASED") : noop("RELEASED");
}

function stop({ ctx, c }: Order) {
  ctx.state.draining = true;
  if (c.cancelActive !== true) return applied("DRAINING");
  cancelRuns(ctx, () => true);
  return applied("STOP_CANCEL");
}

function rollout({ ctx, allowed }: Order) {
  if (!allowed) return refused("STOP_WINS");
  ctx.state.draining = true;
  return applied("ROLLOUT");
}

function cancel({ ctx, c }: Order) {
  return cancelled(ctx, cancelRuns(ctx, cancelTargets(c)), c);
}
/**
 * Ending every run is done when there is none; a named one was not found. A run
 * that ended without proof that its processes did is not nothing.
 */
export function cancelled({ state }: Supervisor, count: number, c: Control) {
  if (count) return applied("CANCEL_REQUESTED");
  if (!c.all) return refused("RUN_NOT_ACTIVE");
  return Object.values(state.records).some(unverified)
    ? refused("CLEANUP_UNVERIFIED")
    : noop("RUN_NOT_ACTIVE");
}

function retry(order: Order) {
  const { ctx, c, at, lane, laneRecords } = order;
  const { state } = ctx;
  if (!lane) return invalid("UNKNOWN_TARGET");
  if (state.instanceHeld || state.held.includes(lane)) return invalid("HELD");
  if (c.newSession === true && c.task)
    return retryFreshSession(order, lane, c.task);
  if (c.confirmCleanup === true) return retryConfirmed(order, lane);
  if (laneRecords.some(retained)) return invalid("CLEANUP_UNVERIFIED");
  const recoverable = laneRecords.filter(
    (record) =>
      record.status === "paused" &&
      (!record.pauseKind ||
        ["failure", "no-progress"].includes(record.pauseKind)) &&
      (!c.task || record.task === c.task),
  );
  if (!recoverable.length) return noop("NOTHING_TO_RECOVER");
  for (const record of recoverable) {
    release(state, record);
    delete record.pauseId;
  }
  bumpLane(state, lane);
  queueNote(state, lane, at, c.text ?? "Operator requested retry", c.task);
  return applied("RETRY");
}

/** Starts the task's next run in a new native session. */
function retryFreshSession(
  { ctx, c, at, laneRecords }: Order,
  lane: Lane,
  task: string,
) {
  const { state } = ctx;
  const target = recoveryTarget(
    laneRecords.filter((r) => r.task === task),
    c,
    [(r) => r.status !== "idle" || unverified(r), (r) => !!r.sessionId],
  );
  const configured = ctx.config.lanes[lane];
  if (typeof target === "string") return invalid(target);
  if (owned(target)) return invalid("LIVE_OWNERSHIP");
  if (target.pauseKind === "operator") return invalid("HELD");
  if (target.pauseKind === "decision") return invalid("DECISION_NEEDS_RESOLVE");
  if (laneRecords.some(retained)) return invalid("CLEANUP_UNVERIFIED");
  if (!target.sessionId) return invalid("NOTHING_TO_RECOVER");
  if (c.expectRun && target.runId !== c.expectRun) return invalid("STALE_RUN");
  if (
    (c.expectSession !== undefined && c.expectSession !== target.sessionId) ||
    !configured ||
    (target.harness ?? "codex") !== harnessName(configured) ||
    target.sessionEpoch !== configured.sessionEpoch
  )
    return invalid("STALE_REVISION");
  target.lastSessionReset = {
    at,
    previousSessionId: target.sessionId,
    note: (c.text ?? "").slice(0, 32768),
  };
  delete target.sessionId;
  release(state, target);
  delete target.pauseId;
  target.reason = "Operator requested a fresh native session";
  bumpLane(state, lane);
  queueNote(state, lane, at, c.text ?? "Fresh native session", task);
  return applied("NEW_SESSION");
}

/** The operator has checked that no process of these runs is left. */
function retryConfirmed({ ctx, c, at, laneRecords }: Order, lane: Lane) {
  const { state } = ctx;
  const target = c.task
    ? recoveryTarget(
        laneRecords.filter((r) => r.task === c.task),
        c,
        [unverified, (r) => r.status !== "idle"],
      )
    : undefined;
  if (typeof target === "string") return invalid(target);
  if (c.expectRun && target?.runId !== c.expectRun) return invalid("STALE_RUN");
  const matches = target ? [target] : laneRecords;
  if (matches.some(owned)) return invalid("LIVE_OWNERSHIP");
  if (!matches.length) return invalid("NOTHING_TO_RECOVER");
  // A process that is positively there outweighs the confirmation.
  const alive = cleanupsStillAlive(matches);
  if (alive.length) {
    for (const record of matches) {
      const run = alive.find((r) => r.runId === record.runId);
      if (run) record.reason = cleanupNotice(run);
    }
    return refused("PROCESSES_ALIVE");
  }
  for (const record of matches) {
    delete record.cleanupUnverified;
    if (
      record.status === "paused" &&
      ["failure", "no-progress"].includes(record.pauseKind ?? "")
    ) {
      release(state, record);
      delete record.pauseId;
    }
  }
  bumpLane(state, lane);
  queueNote(state, lane, at, c.text ?? "Cleanup acknowledged", c.task);
  return applied("CLEANUP_ACKNOWLEDGED");
}

function resolve({ ctx, c, at, lane, laneRecords, board }: Order) {
  const { state } = ctx;
  const matches = laneRecords.filter((r) => r.task === (c.task ?? null));
  if (!lane || !matches.length) return invalid("UNKNOWN_TARGET");
  // One task can have several records; the pause id names the decision.
  const target = matches.find(
    (r) =>
      r.status === "paused" &&
      r.pauseKind === "decision" &&
      !!r.pauseId &&
      r.pauseId === c.pauseId,
  );
  if (!target) return invalid("DECISION_NEEDS_RESOLVE");
  const takesOver = c.resolution === "approve" && isAdvisoryRun(target);
  // No run would ever read this answer. The pause blocks nothing once the task
  // is gone, so it stays: should the task come back, the question stands again.
  if (
    !takesOver &&
    board &&
    undeliverable(operatorNote("", c.task), lane, board, ctx.config)
  )
    return refused("DECISION_CLOSED");
  const asked: Asked = { ...target };
  release(state, target);
  delete target.pauseId;
  bumpLane(state, lane);
  if (takesOver) {
    // The reviewer cannot act on an approval: its request is served.
    // Older releases understand waitingForEvent alone.
    const requestId = target.seen
      .find((event) => event.startsWith("review:"))
      ?.slice("review:".length);
    if (requestId && target.runId)
      target.takenOver = { requestId, runId: target.runId };
    target.waitingForEvent = true;
    target.reason =
      "The operator took the findings over; this review runs again only after a new message or a nudge";
    queueNote(
      state,
      coordinatorOf(ctx.config),
      at,
      `The operator took over the findings of ${lane}'s no-tools review${c.task ? ` of ${c.task}` : ""}${requestId ? ` (request ${requestId})` : ""}. ${lane} will not answer that request: if it is still open, do not wait for a reply and decide the next step from the operator's note. The note: ${c.text ?? ""}`,
      c.task,
    );
    return { ...applied("FINDINGS_TAKEN_OVER"), asked };
  }
  const approved = c.resolution === "approve";
  queueNote(
    state,
    lane,
    at,
    `${approved ? "Approved" : "Denied"}: ${c.text ?? ""}`,
    c.task,
  );
  return { ...applied(approved ? "APPROVED" : "DENIED"), asked };
}

function nudge({ ctx: { state }, c, at, lane, laneRecords }: Order) {
  if (
    c.lane &&
    c.text !== undefined &&
    isWatchdogNote(c.text) &&
    state.notices[c.lane]?.includes(c.text)
  )
    return noop("NOTICE_QUEUED");
  if (!lane) return invalid("UNKNOWN_TARGET");
  // Notes in flight count: they come back if their run fails.
  const waiting = laneRecords.reduce(
    (sum, r) => sum + (r.deliveredNotes?.length ?? 0),
    state.notices[lane]?.length ?? 0,
  );
  if (waiting >= maxNotes) return refused("NOTES_FULL");
  queueNote(state, lane, at, c.text ?? "Operator nudge", c.task);
  return applied("NOTICE_QUEUED");
}
