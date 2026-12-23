export type { Liveness } from "../../liveness.ts";

import { sha256Hex } from "../../hash.ts";
import type { Liveness } from "../../liveness.ts";

/**
 * Who can act on each fault. Every fault is shown in the dashboard and the
 * notice file; only a "coordinator" one may also nudge the coordinator, because
 * a nudge starts a paid run. "operator" faults need a person, and "none" is
 * information only.
 */
const faultActor = {
  "supervisor-dead": "operator",
  "supervisor-stale": "operator",
  "supervisor-unknown": "operator",
  "heartbeat-unknown": "operator",
  "config-mismatch": "operator",
  "steering-stalled": "coordinator",
  "coordinator-long-turn": "none",
  "pause-failure": "operator",
  "pause-unknown": "operator",
  "operation-stalled": "operator",
  "orphan-or-unknown-child": "operator",
  "review-stalled": "coordinator",
  "eligible-stalled": "coordinator",
} as const satisfies Record<string, "coordinator" | "operator" | "none">;
/** Codes that denote a fault worth surfacing; shared by delivery and the dashboard. */
export const faultCodes: ReadonlySet<string> = new Set(Object.keys(faultActor));
const nudgesCoordinator = (code: string) =>
  Object.hasOwn(faultActor, code) &&
  faultActor[code as keyof typeof faultActor] === "coordinator";
/** How the text of every watchdog nudge starts; the supervisor recognises it by this. */
export const watchdogNote = "Watchdog reports an orchestration condition.";
/** The watchdog's own note is no sign that someone answered or steered. */
export const isWatchdogNote = (note: string) => note.startsWith(watchdogNote);
/** How many nudged problems are remembered, so none is nudged twice. */
const maxNudged = 128;
/** The part of its time budget a coordinator run may use before it is "long". */
const longTurnShare = 0.8;
export interface WatchdogInput {
  availableSignals?: string[];
  version: 1;
  now: number;
  desiredRunning: boolean | null;
  supervisor: {
    pid: number | null;
    alive: Liveness;
    heartbeatAt: number | null;
    draining: boolean;
  };
  children: Array<{ pid: number | null; alive: Liveness; retained?: boolean }>;
  /** True when more than the 64-child cap existed; hidden children are treated as unknown, never as dead. */
  childrenTruncated?: boolean;
  config: { loaded: string | null; disk: string | null };
  queue: Array<{
    id: string;
    lane: string;
    state:
      | "eligible"
      | "dependency"
      | "phase"
      | "capacity"
      | "rate"
      | "hold"
      | "config"
      | "paused"
      | "review";
    since: number | null;
    lastProgressAt: number | null;
    /** The coordinator already asked about this and waits for the reply. */
    awaitingReply?: boolean;
    /** The task it is about, when it is about one. */
    task?: string;
    /** Coordinator work that is not a queued run of its own. */
    kind?: "planning" | "disposition";
  }>;
  coordinator: {
    turnStartedAt: number | null;
    oldestUnhandledAt: number | null;
    /** Time budget of one coordinator run; absent when it is not known. */
    maxRunMs?: number;
    /** Held, paused or disabled: a nudge could only wait. */
    blocked?: boolean;
  };
  /** Ids of recent nudges the supervisor consumed without applying them. */
  droppedNudges?: string[];
  availableCapacity: number | null;
  lanePauses?: Array<{
    lane: string;
    reason: "operator" | "failure" | "waiting" | "unknown";
  }>;
  pendingOperations?: Array<{
    id: string;
    kind: "rollout" | "restart" | "stop";
    requestedAt: number;
    state: "queued" | "handled" | "blocked";
  }>;
}
export interface WatchdogSettings {
  version: 1;
  intervalMs: 180000;
  startupGraceMs: number;
  stallMs: number;
  cooldownMs: number;
  backoffMs: number;
  maxBackoffMs: number;
  recoveryEnabled?: boolean;
}
export interface WatchdogState {
  version: 1;
  startedAt: number;
  lastCheckAt: number | null;
  nextCheckAt: number | null;
  lastNoticeAt: number | null;
  lastNoticeKey: string | null;
  restartAttempts: number;
  lastRecoveryAt: number | null;
  /** When a nudge was last queued; `cooldownMs` is the least time between two. */
  lastNudgeAt?: number | null;
  /** Problems the coordinator was nudged about, most recently seen last. */
  nudged?: string[];
  /** The last nudge, forgotten again if the supervisor turns it down. */
  lastNudge?: { id: string; problems: string[] };
}
export interface Observation {
  code: string;
  subject: string | null;
  since: number | null;
}
/** What a nudge says about one problem. */
export interface NudgeSubject {
  code: string;
  lane?: string;
  task?: string;
  kind?: "planning" | "disposition";
}
export interface WatchdogNotice {
  key: string;
  codes: string[];
  /** New problems to nudge the coordinator about; absent when there are none. */
  nudge?: string[];
  /** What each problem in `nudge` is about, in the same order. */
  about?: NudgeSubject[];
}
export type Recovery = "none" | "escalate" | "request-restart";
export interface WatchdogResult {
  availableSignals?: string[];
  codes: string[];
  state: WatchdogState;
  observations: Observation[];
  notice: WatchdogNotice | null;
  recovery: Recovery;
}
const validTime = (n: unknown): boolean =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
const nullableTime = (n: unknown): boolean => n === null || validTime(n);
const live = (n: unknown): boolean =>
  ["alive", "dead", "unknown"].includes(n as string);
const text = (n: unknown): boolean =>
  typeof n === "string" && /^[\w.:/-]{1,256}$/.test(n);
/**
 * One problem: what is wrong, where, and since when. The start time makes a
 * problem that was solved and came back a new one, while one that is only
 * unreadable or hidden for a while (a held lane, no free capacity, a restarted
 * watchdog) is still the one already reported.
 */
const problem = (o: Observation) =>
  `${o.code}:${sha256Hex(JSON.stringify([o.subject, o.since])).slice(0, 16)}`;
const problemList = (n: unknown): boolean =>
  Array.isArray(n) &&
  n.length <= maxNudged &&
  n.every(
    (v) => typeof v === "string" && /^[a-z-]{1,40}:[a-f0-9]{16}$/.test(v),
  );
const nudgeId = (n: unknown): boolean =>
  typeof n === "string" && /^[a-f0-9-]{36}$/.test(n);
/** The state after a nudge about these problems was queued as command `id`. */
export function recordNudge(
  state: WatchdogState,
  problems: string[],
  id: string,
  now: number,
): WatchdogState {
  // The same command again: it was still waiting and now covers these as well.
  const earlier = state.lastNudge?.id === id ? state.lastNudge.problems : [];
  return {
    ...state,
    lastNudgeAt: now,
    nudged: [...(state.nudged ?? []), ...problems].slice(-maxNudged),
    lastNudge: { id, problems: [...earlier, ...problems].slice(-maxNudged) },
  };
}
const invalid = (): never => {
  throw new Error("Invalid watchdog input");
};
export function evaluateWatchdog(
  input: WatchdogInput,
  previous: WatchdogState | null,
  settings: WatchdogSettings,
): WatchdogResult {
  try {
    if (
      settings.version !== 1 ||
      settings.intervalMs !== 180000 ||
      ![
        settings.startupGraceMs,
        settings.stallMs,
        settings.cooldownMs,
        settings.backoffMs,
        settings.maxBackoffMs,
      ].every(validTime) ||
      settings.maxBackoffMs < settings.backoffMs ||
      (settings.recoveryEnabled !== undefined &&
        typeof settings.recoveryEnabled !== "boolean")
    )
      invalid();
    if (
      input.version !== 1 ||
      !validTime(input.now) ||
      ![true, false, null].includes(input.desiredRunning) ||
      !live(input.supervisor.alive) ||
      !(
        input.supervisor.pid === null ||
        (Number.isInteger(input.supervisor.pid) && input.supervisor.pid > 0)
      ) ||
      !nullableTime(input.supervisor.heartbeatAt) ||
      typeof input.supervisor.draining !== "boolean" ||
      !nullableTime(input.availableCapacity)
    )
      invalid();
    if (
      ![input.config.loaded, input.config.disk].every(
        (v) => v === null || text(v),
      ) ||
      ![
        input.coordinator.turnStartedAt,
        input.coordinator.oldestUnhandledAt,
      ].every(nullableTime) ||
      (input.coordinator.maxRunMs !== undefined &&
        !validTime(input.coordinator.maxRunMs)) ||
      (input.coordinator.blocked !== undefined &&
        typeof input.coordinator.blocked !== "boolean") ||
      (input.droppedNudges !== undefined &&
        (input.droppedNudges.length > 200 ||
          !input.droppedNudges.every(nudgeId)))
    )
      invalid();
    if (
      !Array.isArray(input.children) ||
      input.children.length > 64 ||
      (input.childrenTruncated !== undefined &&
        typeof input.childrenTruncated !== "boolean") ||
      input.children.some(
        (c) =>
          (c.pid !== null && (!Number.isInteger(c.pid) || c.pid <= 0)) ||
          !live(c.alive) ||
          (c.retained !== undefined && typeof c.retained !== "boolean"),
      )
    )
      invalid();
    if (
      !Array.isArray(input.queue) ||
      input.queue.length > 64 ||
      input.queue.some(
        (q) =>
          !text(q.id) ||
          !text(q.lane) ||
          ![
            "eligible",
            "dependency",
            "phase",
            "capacity",
            "rate",
            "hold",
            "config",
            "paused",
            "review",
          ].includes(q.state) ||
          !nullableTime(q.since) ||
          !nullableTime(q.lastProgressAt),
      )
    )
      invalid();
    if (
      input.lanePauses &&
      (input.lanePauses.length > 64 ||
        input.lanePauses.some(
          (p) =>
            !text(p.lane) ||
            !["operator", "failure", "waiting", "unknown"].includes(p.reason),
        ))
    )
      invalid();
    if (
      input.pendingOperations &&
      (input.pendingOperations.length > 64 ||
        input.pendingOperations.some(
          (p) =>
            !text(p.id) ||
            !["rollout", "restart", "stop"].includes(p.kind) ||
            !["queued", "handled", "blocked"].includes(p.state) ||
            !validTime(p.requestedAt),
        ))
    )
      invalid();
    if (
      previous &&
      (previous.version !== 1 ||
        !validTime(previous.startedAt) ||
        ![
          previous.lastCheckAt,
          previous.nextCheckAt,
          previous.lastNoticeAt,
          previous.lastRecoveryAt,
        ].every(nullableTime) ||
        !Number.isSafeInteger(previous.restartAttempts) ||
        previous.restartAttempts < 0 ||
        !(
          previous.lastNoticeKey === null ||
          (typeof previous.lastNoticeKey === "string" &&
            previous.lastNoticeKey.length <= 256)
        ) ||
        !nullableTime(previous.lastNudgeAt ?? null) ||
        (previous.nudged !== undefined && !problemList(previous.nudged)) ||
        (previous.lastNudge !== undefined &&
          !(
            nudgeId(previous.lastNudge.id) &&
            problemList(previous.lastNudge.problems)
          )))
    )
      invalid();
  } catch {
    // Malformed shapes (missing objects, wrong types) throw TypeErrors above.
    invalid();
  }
  // A wall-clock step backwards must not kill the daemon: clamp past timestamps.
  const clamp = (value: number | null) =>
    value === null ? null : Math.min(value, input.now);
  const state: WatchdogState = previous
    ? {
        version: 1,
        startedAt: Math.min(previous.startedAt, input.now),
        lastCheckAt: clamp(previous.lastCheckAt),
        nextCheckAt: previous.nextCheckAt,
        lastNoticeAt: clamp(previous.lastNoticeAt),
        lastNoticeKey: previous.lastNoticeKey,
        restartAttempts: previous.restartAttempts,
        lastRecoveryAt: clamp(previous.lastRecoveryAt),
        lastNudgeAt: clamp(previous.lastNudgeAt ?? null),
        nudged: previous.nudged ?? [],
        ...(previous.lastNudge ? { lastNudge: previous.lastNudge } : {}),
      }
    : {
        version: 1,
        startedAt: input.now,
        lastCheckAt: null,
        nextCheckAt: null,
        lastNoticeAt: null,
        lastNoticeKey: null,
        restartAttempts: 0,
        lastRecoveryAt: null,
        lastNudgeAt: null,
        nudged: [],
      };
  // A nudge the supervisor turned down (queued for an earlier generation, say)
  // never reached the coordinator: its problems are due again.
  const dropped = state.lastNudge;
  if (dropped && input.droppedNudges?.includes(dropped.id)) {
    state.nudged = (state.nudged ?? []).filter(
      (entry) => !dropped.problems.includes(entry),
    );
    state.lastNudgeAt = null;
    delete state.lastNudge;
  }
  const observations: Observation[] = [];
  const actionableCodes = new Set<string>();
  const problems = new Map<string, NudgeSubject>();
  const add = (
    code: string,
    subject: string | null = null,
    since: number | null = null,
    nudge = true,
    about: Omit<NudgeSubject, "code"> = {},
  ) => {
    if (nudge && nudgesCoordinator(code))
      problems.set(problem({ code, subject, since }), { code, ...about });
    // Summary health must include every fixed fault code even when bounded
    // detail records have already filled with legitimate queue waits.
    if (
      !code.startsWith("wait-") &&
      ![
        "intentional-stop",
        "draining",
        "desired-unknown",
        "pause-waiting",
        "pause-operator",
      ].includes(code)
    )
      actionableCodes.add(code);
    if (observations.length < 64) observations.push({ code, subject, since });
  };
  const old = (t: number | null) =>
    t !== null && input.now - t >= settings.stallMs;
  const active = input.desiredRunning === true && !input.supervisor.draining;
  const grace = input.now - state.startedAt < settings.startupGraceMs;
  if (!active)
    add(
      input.supervisor.draining
        ? "draining"
        : input.desiredRunning === false
          ? "intentional-stop"
          : "desired-unknown",
    );
  if (active && !grace) {
    if (input.supervisor.alive === "unknown" || input.supervisor.pid === null)
      add("supervisor-unknown");
    else if (input.supervisor.alive === "dead") add("supervisor-dead");
    else if (input.supervisor.heartbeatAt === null) add("heartbeat-unknown");
    else if (old(input.supervisor.heartbeatAt))
      add("supervisor-stale", null, input.supervisor.heartbeatAt);
    if (
      input.childrenTruncated === true ||
      input.children.some(
        (c) =>
          (input.supervisor.alive === "dead" || c.retained === true) &&
          c.alive !== "dead",
      )
    )
      add("orphan-or-unknown-child");
    if (
      input.config.loaded !== null &&
      input.config.disk !== null &&
      input.config.loaded !== input.config.disk
    )
      add("config-mismatch");
    for (const q of input.queue) {
      // Waiting starts at the later of the last run and the enqueue.
      const waited = Math.max(q.lastProgressAt ?? -1, q.since ?? -1);
      const waitingSince = waited < 0 ? null : waited;
      if (!["eligible", "review"].includes(q.state))
        add(`wait-${q.state}`, q.id, q.since);
      else if (
        old(waitingSince) &&
        (q.state === "review" ||
          (input.availableCapacity !== null && input.availableCapacity > 0))
      )
        add(
          q.state === "review" ? "review-stalled" : "eligible-stalled",
          q.id,
          waitingSince,
          q.awaitingReply !== true,
          {
            lane: q.lane,
            ...(q.task ? { task: q.task } : {}),
            ...(q.kind ? { kind: q.kind } : {}),
          },
        );
    }
    if (old(input.coordinator.oldestUnhandledAt))
      add("steering-stalled", null, input.coordinator.oldestUnhandledAt);
    const { turnStartedAt, maxRunMs } = input.coordinator;
    if (
      turnStartedAt !== null &&
      input.now - turnStartedAt >=
        (maxRunMs === undefined ? settings.stallMs : maxRunMs * longTurnShare)
    )
      add("coordinator-long-turn", null, turnStartedAt);
    for (const p of input.lanePauses ?? []) add(`pause-${p.reason}`, p.lane);
    for (const p of input.pendingOperations ?? [])
      if (p.state !== "handled" && old(p.requestedAt))
        add("operation-stalled", p.id, p.requestedAt);
  }
  const codes = [...actionableCodes].sort();
  const key = codes.join(",").slice(0, 256);
  const cooledDown = (at: number | null | undefined) =>
    at === null || at === undefined || input.now - at >= settings.cooldownMs;
  const known = state.nudged ?? [];
  const unreported = [...problems].filter(([id]) => !known.includes(id));
  // Problems still present move to the end, so the bound drops old ones first.
  state.nudged = [
    ...known.filter((entry) => !problems.has(entry)),
    ...known.filter((entry) => problems.has(entry)),
  ];
  // Without a healthy supervisor and a coordinator free to run, a nudge would
  // only wait. The problems stay unreported and are nudged once that changes.
  const reachable =
    input.supervisor.alive === "alive" &&
    input.supervisor.heartbeatAt !== null &&
    !old(input.supervisor.heartbeatAt) &&
    input.coordinator.blocked !== true;
  const nudge =
    unreported.length > 0 && reachable && cooledDown(state.lastNudgeAt);
  const notice: WatchdogNotice | null =
    codes.length > 0 && (nudge || cooledDown(state.lastNoticeAt))
      ? {
          key,
          codes,
          ...(nudge
            ? {
                nudge: unreported.map(([id]) => id),
                about: unreported.map(([, about]) => about),
              }
            : {}),
        }
      : null;
  let recovery: Recovery = codes.length ? "escalate" : "none";
  const backoff = Math.min(
    settings.maxBackoffMs,
    settings.backoffMs * 2 ** Math.min(state.restartAttempts, 52),
  );
  const stopping =
    input.pendingOperations?.some(
      (p) => p.kind === "stop" && p.state !== "handled",
    ) || input.lanePauses?.some((p) => p.reason === "operator");
  if (
    active &&
    !grace &&
    settings.recoveryEnabled === true &&
    !stopping &&
    input.supervisor.pid !== null &&
    input.config.loaded !== null &&
    input.config.loaded === input.config.disk &&
    input.supervisor.alive === "dead" &&
    input.childrenTruncated !== true &&
    input.children.every((c) => c.alive === "dead") &&
    (state.lastRecoveryAt === null ||
      input.now - state.lastRecoveryAt >= backoff)
  ) {
    recovery = "request-restart";
    state.lastRecoveryAt = input.now;
    state.restartAttempts = Math.min(state.restartAttempts + 1, 53);
  }
  if (notice) {
    state.lastNoticeAt = input.now;
    state.lastNoticeKey = key;
  }
  state.lastCheckAt = input.now;
  state.nextCheckAt = input.now + settings.intervalMs;
  return {
    state,
    observations,
    notice,
    recovery,
    codes,
    availableSignals: (input.availableSignals ?? []).filter((signal) =>
      ["queue", "capacity", "oldest steering", "operations"].includes(signal),
    ),
  };
}
