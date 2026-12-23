import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { checkControlDirectory, controlDirectory } from "../../control.ts";
import { durableMkdir, publishJson, readPrivateFile } from "../../io.ts";
import { probeProcess } from "../../liveness.ts";
import {
  coordinatorOf,
  defaultReviewerRoles,
  discoverProject,
  reviewersOf,
  validId,
  validTaskId,
} from "../../project.ts";
import { queueFileName } from "../control-queue.ts";
import { schedulingFingerprint } from "../scheduling.ts";
import { type Config, validateConfig } from "../supervisor.ts";
import { checkAge } from "./dashboard.ts";
import {
  faultCodes,
  type Liveness,
  type NudgeSubject,
  type WatchdogInput,
  type WatchdogNotice,
  type WatchdogResult,
  type WatchdogSettings,
  watchdogNote,
} from "./policy.ts";
import { checkWatchdog, startWatchdog } from "./service.ts";

async function privateJson(path: string, maxBytes = 2097152): Promise<unknown> {
  try {
    return JSON.parse(await readPrivateFile(path, maxBytes));
  } catch {
    return null;
  }
}
function liveness(pid: number | null): Liveness {
  if (!pid || !Number.isSafeInteger(pid)) return "unknown";
  return probeProcess(pid);
}
const time = (value: unknown): number | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : null;
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const pidValue = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
const fingerprint = (value: unknown): string | null =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null;

async function operations(
  control: string,
  now: number,
  commands: unknown,
): Promise<WatchdogInput["pendingOperations"]> {
  // After a fault the file of a consumed command can stay until the next start.
  const consumed = new Set<unknown>(Array.isArray(commands) ? commands : []);
  try {
    const directory = join(control, "commands");
    const stat = await lstat(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      return undefined;
    const files = (await readdir(directory)).filter(
      (name) => queueFileName.test(name) && !consumed.has(name),
    );
    // An arbitrary historical prefix is not evidence that no pending stop or
    // rollout exists. Signal unavailable if this bounded projection overflows.
    if (files.length > 64) return undefined;
    const pending: NonNullable<WatchdogInput["pendingOperations"]> = [];
    for (const file of files) {
      const value = object(await privateJson(join(directory, file), 65536));
      const requestedAt = time(value?.at);
      if (value && !["rollout", "stop"].includes(value.action as string))
        continue;
      if (
        !value ||
        requestedAt === null ||
        requestedAt < 0 ||
        requestedAt > now
      )
        return undefined;
      pending.push({
        id: file.slice(0, -5),
        kind: value.action as "rollout" | "stop",
        state: "queued",
        requestedAt,
      });
    }
    return pending;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
}
const queueState = (
  reason: string,
  lane: string,
  reviewers: readonly string[] = defaultReviewerRoles,
): WatchdogInput["queue"][number]["state"] | null => {
  if (["ELIGIBLE", "SELECTED"].includes(reason))
    return reviewers.includes(lane) ? "review" : "eligible";
  if (
    [
      "CAPACITY",
      "COORDINATOR_RESERVED",
      "LANE_ACTIVE",
      "LANE_SELECTED",
    ].includes(reason)
  )
    return "capacity";
  if (reason === "RATE_LIMITED") return "rate";
  if (
    reason.startsWith("DEPENDENCY_") ||
    [
      "REVISION_PENDING",
      "REVISION_NOT_READY",
      "BASE_UNACCEPTED",
      "TASK_FROZEN",
    ].includes(reason)
  )
    return "dependency";
  if (reason === "PHASE_DISALLOWED") return "phase";
  if (["LANE_HELD", "LANE_DISABLED"].includes(reason)) return "hold";
  if (reason === "FAILURE_PAUSED") return "paused";
  if (
    reason.startsWith("CONFIG") ||
    [
      "UNAUTHORIZED",
      "OWNERSHIP_INVALID",
      "PATH_OVERLAP",
      "TASK_MISSING",
      "SCHEDULE_INPUT_OVERFLOW",
    ].includes(reason)
  )
    return "config";
  return null;
};
/** Nudges the supervisor consumed but refused or found stale. */
const droppedNudges = (log: unknown): string[] =>
  (Array.isArray(log) ? log.slice(-200) : []).flatMap((value) => {
    const entry = object(value);
    return entry?.action === "nudge" &&
      typeof entry.id === "string" &&
      queueFileName.test(`${entry.id}.json`) &&
      !["applied", "noop"].includes(entry.outcome as string)
      ? [entry.id]
      : [];
  });
export async function readHealth(
  control: string,
  now = Date.now(),
  observe: (pid: number | null) => Liveness = liveness,
): Promise<WatchdogInput> {
  const state = object(await privateJson(join(control, "state.json")));
  const config = await privateJson(join(control, "config.json"));
  const coordinator = coordinatorOf(config as Config);
  const desired = object(await privateJson(join(control, "desired.json")));
  const rawRecords = object(state?.records);
  const recordValues = Object.values(rawRecords ?? {});
  const records = recordValues
    .map(object)
    .filter(
      (r): r is Record<string, unknown> =>
        r !== null &&
        typeof r.lane === "string" &&
        validId(r.lane) &&
        ["running", "idle", "paused"].includes(r.status as string),
    );
  // History is bounded by the private-file read limit, not an insertion-order
  // prefix: new task/review sessions must not disappear behind old records.
  // Pauses and coordinator turns describe the latest session for each lane;
  // all recorded running children remain relevant to orphan detection.
  const latest = new Map<string, Record<string, unknown>>();
  const activity = (record: Record<string, unknown>) =>
    Math.max(time(record.startedAt) ?? -1, time(record.finishedAt) ?? -1);
  for (const record of records) {
    const lane = record.lane as string;
    const previous = latest.get(lane);
    if (!previous || activity(record) >= activity(previous))
      latest.set(lane, record);
  }
  const currentRecords = [...latest.values()];
  const held =
    Array.isArray(state?.held) &&
    state.held.every((lane) => typeof lane === "string" && validId(lane))
      ? (state.held as string[])
      : null;
  // `pause --all` holds every lane while the queue still shows work as ready.
  const instanceHeld = state?.instanceHeld === true;
  const coordinatorHeld = instanceHeld || held?.includes(coordinator) === true;
  const coordinatorRecord = latest.get(coordinator);
  const coordinatorConfig = object(
    object(object(config)?.lanes)?.[coordinator],
  );
  const runMinutes =
    coordinatorConfig?.maxRunMinutes ?? object(config)?.maxRunMinutes;
  const pid = pidValue(state?.pid);
  const supervisorAlive = observe(pid);
  let disk: string | null = null;
  try {
    disk = schedulingFingerprint(validateConfig(config as Config));
  } catch {
    /* unavailable configuration */
  }
  const instant = (value: unknown): number | null =>
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= now
      ? value
      : null;
  const attention = object(state?.attention);
  const queue: WatchdogInput["queue"] = [];
  const planningSince = instant(attention?.planningSince);
  const schedule = object(state?.queue);
  const rows =
    schedule?.version === 1 && Array.isArray(schedule.queue)
      ? schedule.queue
      : [];
  const projected = rows.flatMap((row) => {
    const value = object(row);
    if (
      !value ||
      typeof value.key !== "string" ||
      !/^[\w.:/-]{1,256}$/.test(value.key) ||
      !validId(value.lane) ||
      !["eligible", "selected", "blocked", "capacity"].includes(
        value.status as string,
      ) ||
      typeof value.reason !== "string"
    )
      return [];
    const wait = queueState(
      value.reason,
      value.lane as string,
      reviewersOf(config as Config),
    );
    if (!wait) return [];
    const since = instant(object(value.components)?.enqueue);
    const progress = records
      .filter(
        (record) => record.lane === value.lane && record.task === value.taskId,
      )
      .flatMap((record) =>
        [time(record.startedAt), time(record.finishedAt)].flatMap((at) =>
          at !== null && instant(at) !== null ? [at] : [],
        ),
      );
    return [
      {
        id: value.key,
        lane: value.lane as string,
        ...(validTaskId(value.taskId) ? { task: value.taskId } : {}),
        state: instanceHeld ? ("hold" as const) : wait,
        since,
        lastProgressAt: progress.length ? Math.max(...progress) : null,
      },
    ];
  });
  // Bounded details prioritize actionable waits, not a benign historical prefix.
  projected.sort(
    (a, b) =>
      Number(!["eligible", "review"].includes(a.state)) -
      Number(!["eligible", "review"].includes(b.state)),
  );
  if (
    planningSince !== null &&
    typeof attention?.backlog === "number" &&
    Number.isSafeInteger(attention.backlog) &&
    attention.backlog > 0
  ) {
    const blocked = projected.find(
      (entry) =>
        entry.lane === coordinator &&
        !["eligible", "review"].includes(entry.state),
    );
    queue.push({
      id: `${coordinator}:planning`,
      lane: coordinator,
      state: coordinatorHeld ? "hold" : (blocked?.state ?? "eligible"),
      since: planningSince,
      lastProgressAt: planningSince,
      kind: "planning",
    });
  }
  const oldestReady = instant(attention?.oldestReadyAt);
  if (oldestReady !== null) {
    const blocked = projected.find(
      (entry) =>
        entry.lane === coordinator &&
        !["eligible", "review"].includes(entry.state),
    );
    queue.push({
      id: `${coordinator}:disposition`,
      lane: coordinator,
      state: coordinatorHeld ? "hold" : (blocked?.state ?? "review"),
      since: oldestReady,
      lastProgressAt: oldestReady,
      kind: "disposition",
      ...(validTaskId(attention?.oldestReadyTask)
        ? { task: attention.oldestReadyTask }
        : {}),
      ...(coordinatorRecord?.waitingForEvent === true
        ? { awaitingReply: true }
        : {}),
    });
  }
  queue.push(...projected.slice(0, 64 - queue.length));
  const maxParallel = object(state?.scheduling)?.maxParallel;
  const pendingOperations = await operations(control, now, state?.commands);
  const availableCapacity =
    typeof maxParallel === "number" &&
    Number.isInteger(maxParallel) &&
    maxParallel >= 1 &&
    maxParallel <= 4 &&
    rawRecords !== null &&
    records.length === recordValues.length
      ? Math.max(
          0,
          maxParallel -
            records.filter((record) => record.status === "running").length,
        )
      : null;
  const availableSignals = [
    ...(schedule?.version === 1 &&
    Array.isArray(schedule.queue) &&
    rows.length <= 64 &&
    projected.length === rows.length
      ? ["queue"]
      : []),
    ...(availableCapacity !== null ? ["capacity"] : []),
    ...(attention?.oldestUnhandledAt === null ||
    instant(attention?.oldestUnhandledAt) !== null
      ? ["oldest steering"]
      : []),
    ...(pendingOperations !== undefined ? ["operations"] : []),
  ];
  // The policy rejects more than 64 children: running first, then unverified/retained, then the rest.
  const childRank = (r: (typeof records)[number]) =>
    r.status === "running" && r.cleanupUnverified !== true
      ? 0
      : r.cleanupUnverified === true
        ? 1
        : 2;
  const childRows = records
    .filter(
      (r) =>
        r.status === "running" ||
        r.cleanupUnverified === true ||
        pidValue(r.processGroupId) !== null ||
        pidValue(r.pid) !== null,
    )
    .sort((a, b) => childRank(a) - childRank(b));
  return {
    version: 1,
    now,
    availableSignals,
    desiredRunning:
      typeof desired?.desiredRunning === "boolean"
        ? desired.desiredRunning
        : null,
    supervisor: {
      pid,
      alive: supervisorAlive,
      heartbeatAt: time(state?.checkedAt),
      draining:
        state?.draining === true &&
        state?.running === true &&
        supervisorAlive === "alive",
    },
    children: childRows.slice(0, 64).map((r) => {
      const pid = pidValue(r.pid) ?? pidValue(r.processGroupId);
      const observed = pidValue(r.processGroupId)
        ? observe(-(pidValue(r.processGroupId) as number))
        : pid === null
          ? "unknown"
          : observe(pid);
      return {
        ...(r.status !== "running" || r.cleanupUnverified === true
          ? { retained: true }
          : {}),
        pid,
        alive:
          r.cleanupUnverified === true && observed === "dead"
            ? ("unknown" as const)
            : observed,
      };
    }),
    ...(childRows.length > 64 ? { childrenTruncated: true } : {}),
    config: {
      loaded: fingerprint(object(state?.scheduling)?.fingerprint),
      disk,
    },
    queue,
    coordinator: {
      turnStartedAt: time(
        currentRecords.find(
          (r) => r.lane === coordinator && r.status === "running",
        )?.startedAt,
      ),
      oldestUnhandledAt: coordinatorHeld
        ? null
        : instant(attention?.oldestUnhandledAt),
      ...(typeof runMinutes === "number" && runMinutes > 0
        ? { maxRunMs: runMinutes * 60000 }
        : {}),
      blocked:
        coordinatorHeld ||
        coordinatorRecord?.status === "paused" ||
        coordinatorConfig?.enabled !== true,
    },
    droppedNudges: droppedNudges(state?.controlLog),
    availableCapacity,
    lanePauses: instanceHeld
      ? [
          ...new Set([
            ...Object.keys(object(object(config)?.lanes) ?? {}).filter(validId),
            ...latest.keys(),
            ...queue.map((entry) => entry.lane),
          ]),
        ]
          .slice(0, 64)
          .map((lane) => ({ lane, reason: "operator" as const }))
      : currentRecords
          .filter((r) => r.status === "paused")
          .slice(0, 64)
          .map((r) => ({
            lane: r.lane as string,
            reason: held?.includes(r.lane as string)
              ? "operator"
              : ["failure", "no-progress"].includes(r.pauseKind as string)
                ? "failure"
                : ["operator", "decision"].includes(r.pauseKind as string)
                  ? "operator"
                  : r.waitingForEvent === true
                    ? "waiting"
                    : "unknown",
          })),
    ...(pendingOperations ? { pendingOperations } : {}),
  };
}
export const settings: WatchdogSettings = {
  version: 1,
  intervalMs: 180000,
  startupGraceMs: 180000,
  stallMs: 600000,
  cooldownMs: 900000,
  backoffMs: 180000,
  maxBackoffMs: 3600000,
  recoveryEnabled: false,
};
/** How many problems one nudge describes; the board shows any others. */
const maxDescribed = 5;
const describe = ({ code, lane, task, kind }: NudgeSubject) => {
  if (code === "steering-stalled")
    return "Someone is waiting for you: an open message to you or an operator note has gone unhandled. Read your inbox and answer it";
  if (kind === "planning")
    return "Backlog tasks wait for your planning: none is assigned. Assign the next one or say on the board why not";
  if (kind === "disposition")
    return `${task ? `Task ${task}` : "A task"} was reported ready and waits for you: request its review or changes, or accept it`;
  if (code === "review-stalled")
    return `${task ? `The review of task ${task}` : "A review"}${lane ? ` by agent ${lane}` : ""} is due but does not start or finish`;
  return `${task ? `Task ${task}` : "Board work"}${lane ? ` for agent ${lane}` : ""} could start, but no run does. Check what it waits for`;
};
/**
 * The note for the coordinator, which cannot read the watchdog's status. The
 * same problems always give the same text: an equal waiting note is not queued
 * again. Only validated ids and fixed words go in, so nothing needs escaping.
 */
export function nudgeText(about: NudgeSubject[]) {
  const lines = [
    ...new Set(
      about
        .map(({ code, lane, task, kind }) => ({
          code,
          ...(validId(lane) ? { lane } : {}),
          ...(validTaskId(task) ? { task } : {}),
          ...(kind ? { kind } : {}),
        }))
        .map(describe),
    ),
  ].sort();
  const more = lines.length - maxDescribed;
  return [
    watchdogNote,
    ...lines.slice(0, maxDescribed).map((line) => `${line}.`),
    ...(more > 0 ? [`${more} more stalled item(s) are on the board.`] : []),
    "Preserve operator holds, failure pauses, phase gates and runtime budgets.",
  ].join(" ");
}
/** The id of an earlier nudge with this text, still waiting for the supervisor. */
async function queuedNudge(directory: string, consumed: unknown, note: string) {
  const done = new Set(Array.isArray(consumed) ? consumed : []);
  const files = (await readdir(directory)).filter(
    (name) => queueFileName.test(name) && !done.has(name),
  );
  for (const file of files.slice(0, 1000)) {
    const value = object(await privateJson(join(directory, file), 65536));
    if (value?.action === "nudge" && value.text === note)
      return file.slice(0, -5);
  }
  return null;
}
/**
 * Writes the notice file and, when the notice names new problems, queues one
 * nudge for the coordinator. Resolves to the id of the nudge that will tell it
 * about them, or null when none could be queued.
 */
export async function deliverNotice(
  control: string,
  notice: WatchdogNotice,
): Promise<string | null> {
  const codes = [
    ...new Set(notice.codes.filter((code) => faultCodes.has(code))),
  ].sort();
  if (!codes.length) return null;
  const safeDirectory = async (path: string) => {
    await durableMkdir(path);
    const st = await lstat(path);
    if (!st.isDirectory() || st.isSymbolicLink())
      throw Error("Unsafe notice directory");
  };
  const atomicNotice = (path: string, value: unknown) =>
    publishJson(path, value, { directoryRoot: control });
  const directory = join(control, "watchdog");
  await safeDirectory(directory);
  await atomicNotice(join(directory, "notice.json"), {
    version: 1,
    at: new Date().toISOString(),
    key: codes.join(","),
    codes,
  });
  if (!notice.nudge?.length) return null;
  // A nudge is a bounded informational wake-up, never a retry, acceptance,
  // budget increase, service restart, or override of an intentional stop/hold.
  const intent = object(await privateJson(join(control, "desired.json")));
  const state = object(await privateJson(join(control, "state.json")));
  if (
    intent?.desiredRunning !== true ||
    state?.running !== true ||
    typeof state.generation !== "string"
  )
    return null;
  await safeDirectory(control);
  await safeDirectory(join(control, "commands"));
  const text = nudgeText(notice.about ?? codes.map((code) => ({ code })));
  // A hung supervisor consumes nothing: the same nudge need not wait twice.
  const waiting = await queuedNudge(
    join(control, "commands"),
    state.commands,
    text,
  );
  if (waiting) return waiting;
  const id = randomUUID();
  await atomicNotice(join(control, "commands", `${id}.json`), {
    action: "nudge",
    generation: state.generation,
    lane: coordinatorOf(
      (await privateJson(join(control, "config.json"))) as Config,
    ),
    at: new Date().toISOString(),
    text,
  });
  return id;
}
export async function watchdogMain(
  args = process.argv.slice(2),
  where?: { control: string },
) {
  const action = args[0];
  if (!["start", "once", "status"].includes(action ?? ""))
    throw Error("Use start|once|status");
  // Control state lives outside the project store; see src/control.ts.
  const control =
    where?.control ?? controlDirectory(discoverProject(process.cwd()).primary);
  if (!isAbsolute(control)) throw Error("Control directory must be absolute");
  checkControlDirectory(control);
  const directory = join(control, "watchdog");
  if (action === "status") {
    const latest = object(await privateJson(join(directory, "latest.json")));
    console.log(
      JSON.stringify(
        latest && { ...latest, ...checkAge(latest.checkedAt, Date.now()) },
      ),
    );
    return;
  }
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => controller.abort());
  const options = {
    directory,
    settings,
    signal: controller.signal,
    readInput: () => readHealth(control),
    notify: (notice: WatchdogNotice) => deliverNotice(control, notice),
    requestRecovery: async () => {
      throw Error("Notice-only runner cannot restart supervisor");
    },
  };
  if (action === "once") {
    const result = await checkWatchdog(options);
    if (controller.signal.aborted) return;
    console.log(
      result
        ? checkSummary(result)
        : skippedSummary(
            object(await privateJson(join(directory, "latest.json"))),
            Date.now(),
          ),
    );
  } else {
    console.log(
      `Watchdog starting: checks every ${settings.intervalMs / 1000} s and reports no fault for the first ${settings.startupGraceMs / 1000} s. Read results with \`crewplane watchdog status\`; stop with Ctrl-C.`,
    );
    await startWatchdog(options);
  }
}
/** What one `watchdog once` found, in one line. */
function checkSummary({ codes, observations, state }: WatchdogResult) {
  if (codes.length)
    return `Watchdog check: ${codes.join(", ")}. Details: crewplane watchdog status.`;
  const idle = observations.find((entry) =>
    ["intentional-stop", "draining", "desired-unknown"].includes(entry.code),
  );
  if (idle)
    return `Watchdog check: faults are not checked while the supervisor is not meant to be running (${idle.code}).`;
  const graceLeft =
    state.startedAt + settings.startupGraceMs - (state.lastCheckAt ?? 0);
  return graceLeft > 0
    ? `Watchdog check: still in startup grace, so no fault is reported yet. Run it again in ${Math.ceil(graceLeft / 1000)} s.`
    : "Watchdog check: nothing to report.";
}
/** Why `watchdog once` did not check: the last one is too recent. */
function skippedSummary(latest: Record<string, unknown> | null, now: number) {
  const { ageSeconds } = checkAge(latest?.checkedAt, now);
  const next =
    typeof latest?.nextCheck === "number"
      ? Math.max(0, Math.ceil((latest.nextCheck - now) / 1000))
      : null;
  return `Watchdog did not check: the last check was ${ageSeconds ?? "?"} s ago and the next is due in ${next ?? "?"} s. Read it with \`crewplane watchdog status\`.`;
}
if (import.meta.main)
  watchdogMain().catch((error: unknown) => {
    // Fixed-message errors only; filesystem errors report their code, not paths.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const detail =
      typeof code === "string"
        ? code
        : error instanceof Error
          ? error.message.slice(0, 200)
          : "unknown";
    console.error(`Watchdog failed (${detail}); inspect private health state`);
    process.exitCode = 1;
  });
