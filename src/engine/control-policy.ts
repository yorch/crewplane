import type {
  ControlLogEntry,
  Lane,
  RecordState,
  State,
} from "../contracts.ts";
import { validId, validTaskId } from "../project.ts";
import { countRun } from "./cost-totals.ts";

export type ControlAction =
  | "pause"
  | "resume"
  | "stop"
  | "rollout"
  | "cancel"
  | "retry"
  | "resolve"
  | "nudge";
export interface Control {
  v: 1 | 2;
  action: ControlAction | "invalid";
  generation?: string;
  issuer?: string;
  lane?: Lane;
  task?: string;
  run?: string;
  all?: boolean;
  confirmCleanup?: boolean;
  newSession?: boolean;
  resolution?: "approve" | "deny";
  pauseId?: string;
  cancelActive?: boolean;
  text?: string;
  at?: string;
  expectRev?: number;
  expectRun?: string;
  expectSession?: string;
}
const actions = [
  "pause",
  "resume",
  "stop",
  "rollout",
  "cancel",
  "retry",
  "resolve",
  "nudge",
] as const;
/** Verbs that only ever narrow what runs: safe to apply late or queue widely. */
export const narrowingActions = ["pause", "stop", "cancel"] as const;
export const isNarrowingAction = (action: string) =>
  (narrowingActions as readonly string[]).includes(action);
/**
 * Instants in NEW command files: at most nanosecond precision, so a command's
 * `at` (copied into its control log entry) can never outgrow a history line.
 */
const iso = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value));
/** Persisted state keeps loading entries written before the fraction bound. */
const storedIso = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) &&
  Number.isFinite(Date.parse(value));
const optionalText = (value: unknown) =>
  value === undefined || (typeof value === "string" && value.length <= 32768);
const optionalIdentifier = (value: unknown, pattern: RegExp) =>
  value === undefined || (typeof value === "string" && pattern.test(value));
const rev = (value: unknown) =>
  value === undefined ||
  (Number.isSafeInteger(value) && (value as number) >= 0);
export function control(value: unknown): Control {
  const invalid = { v: 2, action: "invalid" } as Control;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid;
  const c = value as Record<string, unknown>;
  const v = c.v === undefined ? 1 : c.v;
  if (v !== 1 && v !== 2) return invalid;
  if (
    typeof c.action !== "string" ||
    !(actions as readonly string[]).includes(c.action)
  )
    return invalid;
  const action = c.action as ControlAction;
  if (!optionalText(c.text)) return invalid;
  if (c.at !== undefined && !iso(c.at)) return invalid;
  if (!rev(c.expectRev)) return invalid;
  if (
    !optionalIdentifier(c.expectRun, /^\d{13}-[a-f0-9-]{36}$/) ||
    !optionalIdentifier(c.expectSession, /^[A-Za-z0-9_-]{1,80}$/)
  )
    return invalid;
  if (
    c.issuer !== undefined &&
    (typeof c.issuer !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(c.issuer))
  )
    return invalid;
  const allowed: Record<string, string[]> = {
    pause: ["lane", "all"],
    resume: ["lane", "all"],
    stop: ["cancelActive"],
    rollout: [],
    cancel: ["lane", "run", "all"],
    retry: ["lane", "task", "confirmCleanup", "newSession", "text"],
    resolve: ["lane", "task", "pauseId", "resolution", "text"],
    nudge: ["lane", "task", "text"],
  };
  for (const key of [
    "lane",
    "task",
    "run",
    "all",
    "confirmCleanup",
    "newSession",
    "resolution",
    "pauseId",
    "cancelActive",
    "text",
  ])
    if (c[key] !== undefined && !allowed[action]?.includes(key)) return invalid;
  const lane = typeof c.lane === "string" ? (c.lane as Lane) : undefined;
  const task = typeof c.task === "string" ? c.task : undefined;
  const run = typeof c.run === "string" ? c.run : undefined;
  const all = c.all === true;
  const text = typeof c.text === "string" ? c.text : undefined;
  const textRequired = () => typeof text === "string" && !!text.trim();
  if (c.confirmCleanup !== undefined && c.confirmCleanup !== true)
    return invalid;
  if (c.newSession !== undefined && c.newSession !== true) return invalid;
  if (c.all !== undefined && c.all !== true) return invalid;
  if (c.cancelActive !== undefined && c.cancelActive !== true) return invalid;
  switch (action) {
    case "pause":
    case "resume":
      if ((lane !== undefined) === all || text !== undefined) return invalid;
      break;
    case "stop":
    case "rollout":
      if (lane || task || run || all || text !== undefined) return invalid;
      break;
    case "cancel":
      if (all) {
        if (lane || run || task) return invalid;
      } else if (!lane || !run || !/^\d{13}-[a-f0-9-]{36}$/.test(run) || task)
        return invalid;
      if (text !== undefined) return invalid;
      break;
    case "retry":
      if (!lane || all || !optionalText(text)) return invalid;
      if (c.newSession === true) {
        if (!task || !validTaskId(task) || !textRequired()) return invalid;
        if (c.confirmCleanup === true) return invalid;
      } else if (c.confirmCleanup === true) {
        if (!textRequired()) return invalid;
        if (task !== undefined && !validTaskId(task)) return invalid;
      } else if (task !== undefined || c.resolution !== undefined)
        return invalid;
      break;
    case "resolve":
      if (
        !lane ||
        all ||
        (task !== undefined && !validTaskId(task)) ||
        !textRequired() ||
        !c.pauseId ||
        typeof c.pauseId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(c.pauseId) ||
        (c.resolution !== "approve" && c.resolution !== "deny")
      )
        return invalid;
      break;
    case "nudge":
      if (!lane || all || !textRequired()) return invalid;
      if (task !== undefined && !validTaskId(task)) return invalid;
      break;
  }
  if (lane && !validId(lane)) return invalid;
  if (run && !/^\d{13}-[a-f0-9-]{36}$/.test(run)) return invalid;
  return {
    v,
    action,
    ...(typeof c.generation === "string" ? { generation: c.generation } : {}),
    ...(typeof c.issuer === "string" ? { issuer: c.issuer } : {}),
    ...(lane ? { lane } : {}),
    ...(task ? { task } : {}),
    ...(run ? { run } : {}),
    ...(all ? { all: true } : {}),
    ...(c.cancelActive === true ? { cancelActive: true } : {}),
    ...(c.confirmCleanup === true ? { confirmCleanup: true } : {}),
    ...(c.newSession === true ? { newSession: true } : {}),
    ...(c.resolution === "approve" || c.resolution === "deny"
      ? { resolution: c.resolution }
      : {}),
    ...(typeof c.pauseId === "string" ? { pauseId: c.pauseId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(typeof c.at === "string" ? { at: c.at } : {}),
    ...(typeof c.expectRev === "number" ? { expectRev: c.expectRev } : {}),
    ...(typeof c.expectRun === "string" ? { expectRun: c.expectRun } : {}),
    ...(typeof c.expectSession === "string"
      ? { expectSession: c.expectSession }
      : {}),
  };
}
/** Task tags are a text prefix because state v2 stores notes as plain strings. */
const noteTag = /^\[task:([^\]\s]+)\] /;
/** The stored form of an operator note; untagged text can never read as tagged. */
export const operatorNote = (text: string, task?: string) =>
  (task ? `[task:${task}] ${text}` : noteTag.test(text) ? ` ${text}` : text)
    // Persisted state refuses longer notes.
    .slice(0, 32768);
export const noteTask = (note: string) => noteTag.exec(note)?.[1] ?? null;
/**
 * Whether a run of this work delivers the note. Scheduling and launch must agree:
 * a note that makes work due but is never delivered relaunches it for ever. The
 * coordinator's own work has no task, so it receives every note, tag included.
 */
export const noteAppliesTo = (
  note: string,
  work: { lane: Lane; task: string | null },
  coordinator: Lane,
) => {
  const task = noteTask(note);
  return task === null || work.lane === coordinator || task === work.task;
};

/** What a refused answer to a decision means, for the terminal. */
export const closedDecision =
  "that decision is closed: its task was accepted or given to another agent. Your answer was not applied and no agent was told";

/** How many operator notes can wait for one lane. */
export const maxNotes = 100;
const validNotes = (notes: unknown) =>
  Array.isArray(notes) &&
  notes.length <= maxNotes &&
  notes.every((n) => typeof n === "string" && n.length <= 32768);
export function validState(value: unknown): value is State {
  if (!value || typeof value !== "object") return false;
  const s = value as State;
  if (
    ![1, 2].includes(s.version) ||
    !s.records ||
    typeof s.records !== "object" ||
    Array.isArray(s.records) ||
    !Array.isArray(s.held) ||
    s.held.some((l) => !validId(l)) ||
    !Array.isArray(s.commands) ||
    !s.commands.every((x) => typeof x === "string") ||
    !s.notices ||
    typeof s.notices !== "object" ||
    (s.instanceHeld !== undefined && typeof s.instanceHeld !== "boolean") ||
    (s.laneRev !== undefined &&
      (!s.laneRev ||
        typeof s.laneRev !== "object" ||
        Array.isArray(s.laneRev) ||
        Object.entries(s.laneRev).some(
          ([lane, revision]) => !validId(lane) || !rev(revision),
        ))) ||
    (s.controlSeq !== undefined && !rev(s.controlSeq)) ||
    (s.controlLog !== undefined &&
      (!Array.isArray(s.controlLog) ||
        s.controlLog.length > 200 ||
        s.controlLog.some(
          (entry) =>
            !entry ||
            typeof entry.id !== "string" ||
            !/^[a-f0-9-]{36}$/.test(entry.id) ||
            !rev(entry.seq) ||
            typeof entry.action !== "string" ||
            !["instance", "lane", "task", "run"].includes(entry.scope) ||
            (entry.target !== null && typeof entry.target !== "string") ||
            !["applied", "noop", "refused", "stale", "invalid"].includes(
              entry.outcome,
            ) ||
            typeof entry.code !== "string" ||
            !storedIso(entry.at) ||
            (entry.issuer !== null && typeof entry.issuer !== "string"),
        )))
  )
    return false;
  if (
    s.retiredRuns !== undefined &&
    (!s.retiredRuns ||
      typeof s.retiredRuns !== "object" ||
      Array.isArray(s.retiredRuns) ||
      Object.entries(s.retiredRuns).some(
        ([lane, runs]) =>
          !validId(lane) ||
          !Array.isArray(runs) ||
          runs.length > 60 ||
          runs.some((n) => !Number.isSafeInteger(n) || n < 0),
      ))
  )
    return false;
  // Process identities are only ever real children: never PID 0/1, and the
  // process group is the child's own pid, so kill(-pgid) can never address
  // "every process" or init's group.
  const identity = (n: unknown) =>
    n === undefined || (Number.isSafeInteger(n) && (n as number) > 1);
  for (const r of Object.values(s.records))
    if (
      r &&
      (!identity(r.pid) ||
        !identity(r.processGroupId) ||
        (r.pid !== undefined &&
          r.processGroupId !== undefined &&
          r.pid !== r.processGroupId))
    )
      return false;
  for (const [key, r] of Object.entries(s.records))
    if (
      !r ||
      r.key !== key ||
      !validId(r.lane) ||
      !["running", "idle", "paused"].includes(r.status) ||
      typeof r.cwd !== "string" ||
      !Array.isArray(r.seen) ||
      !r.seen.every((x) => typeof x === "string") ||
      !Array.isArray(r.runs) ||
      !r.runs.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      ![r.noProgress, r.inputTokens, r.outputTokens].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      (r.permissionDenials !== undefined &&
        (!Number.isSafeInteger(r.permissionDenials) ||
          r.permissionDenials < 0)) ||
      (r.permissionDenialsKnown !== undefined &&
        typeof r.permissionDenialsKnown !== "boolean") ||
      (r.reportedCostUsd !== undefined &&
        (typeof r.reportedCostUsd !== "number" ||
          !Number.isFinite(r.reportedCostUsd) ||
          r.reportedCostUsd < 0 ||
          r.reportedCostUsd > 1e6)) ||
      (r.costKnown !== undefined && typeof r.costKnown !== "boolean") ||
      (r.pauseId !== undefined &&
        (typeof r.pauseId !== "string" ||
          !/^[a-f0-9-]{36}$/.test(r.pauseId))) ||
      (r.cancelRequested !== undefined &&
        typeof r.cancelRequested !== "boolean") ||
      (r.deliveredNotes !== undefined && !validNotes(r.deliveredNotes)) ||
      (r.takenOver !== undefined &&
        (!r.takenOver ||
          typeof r.takenOver.requestId !== "string" ||
          typeof r.takenOver.runId !== "string")) ||
      (r.lastSessionReset !== undefined &&
        (!r.lastSessionReset ||
          typeof r.lastSessionReset !== "object" ||
          typeof r.lastSessionReset.at !== "string" ||
          !Number.isFinite(Date.parse(r.lastSessionReset.at)) ||
          typeof r.lastSessionReset.previousSessionId !== "string" ||
          typeof r.lastSessionReset.note !== "string" ||
          r.lastSessionReset.note.length > 32768))
    )
      return false;
  if (
    s.controlOutcome !== undefined &&
    (!s.controlOutcome ||
      typeof s.controlOutcome !== "object" ||
      Array.isArray(s.controlOutcome) ||
      Object.entries(s.controlOutcome).some(
        ([lane, outcome]) =>
          !validId(lane) ||
          !outcome ||
          typeof outcome.action !== "string" ||
          !["applied", "refused"].includes(outcome.outcome) ||
          typeof outcome.reason !== "string" ||
          outcome.reason.length > 2000 ||
          typeof outcome.at !== "string" ||
          !Number.isFinite(Date.parse(outcome.at)),
      ))
  )
    return false;
  return Object.entries(s.notices).every(
    ([l, notes]) => validId(l) && validNotes(notes),
  );
}

/** The scope and target a control is recorded under in the control log. */
export function controlSubject(c: Control): {
  scope: "instance" | "lane" | "task" | "run";
  target: string | null;
} {
  return {
    scope: c.all ? "instance" : c.run ? "run" : c.task ? "task" : "lane",
    target: c.all ? "all" : (c.run ?? c.task ?? c.lane ?? null),
  };
}

/**
 * The one record of a lane's task that a recovery verb means, or the code that
 * refuses it. A task can have several records (one per review request or
 * assignment): the run or session the operator named decides, then the first of
 * `needs` that any of them meets.
 */
export function recoveryTarget(
  records: RecordState[],
  c: Pick<Control, "expectRun" | "expectSession">,
  needs: Array<(record: RecordState) => boolean>,
): RecordState | string {
  const [first] = records;
  if (!first) return "UNKNOWN_TARGET";
  // The caller compares the pins of a single record in its own order.
  if (records.length === 1) return first;
  let left = records;
  if (c.expectRun) {
    left = left.filter((r) => r.runId === c.expectRun);
    if (!left.length) return "STALE_RUN";
  }
  if (c.expectSession !== undefined) {
    left = left.filter((r) => r.sessionId === c.expectSession);
    if (!left.length) return "STALE_REVISION";
  }
  for (const need of needs) {
    if (left.length === 1) break;
    const matching = left.filter(need);
    if (matching.length) {
      left = matching;
      break;
    }
  }
  return left.length === 1 && left[0] ? left[0] : "AMBIGUOUS_TARGET";
}

/**
 * Pause the record of a run that ended without its supervisor. For the holder
 * of the supervisor lease only, and once the process is known to be gone.
 */
export function abandonRun(state: State, record: RecordState, reason: string) {
  delete record.pid;
  delete record.processGroupId;
  delete record.cancelRequested;
  countRun(state, record, null);
  record.status = "paused";
  record.pauseKind = "failure";
  record.reason = reason;
  record.finishedAt = new Date().toISOString();
  // The revision pins every widening command (see the supervisor's transition).
  state.laneRev ??= {};
  state.laneRev[record.lane] = (state.laneRev[record.lane] ?? 0) + 1;
}

/** Record a command's one outcome in the state. The caller persists it. */
export function recordOutcome(
  state: State,
  file: string,
  c: Control,
  outcome: ControlLogEntry["outcome"],
  code: string,
  at: string,
) {
  const { scope, target } = controlSubject(c);
  state.controlSeq = (state.controlSeq ?? 0) + 1;
  state.controlLog = [
    ...(state.controlLog ?? []),
    {
      id: file.replace(/\.json$/, ""),
      seq: state.controlSeq,
      action: c.action,
      scope,
      target,
      outcome,
      code,
      at,
      issuer: c.issuer ?? null,
      ...(scope === "task" && c.lane ? { lane: c.lane } : {}),
    },
  ].slice(-200);
  if (c.lane) {
    state.controlOutcome ??= {};
    state.controlOutcome[c.lane] = {
      action: c.action,
      outcome:
        outcome === "applied" || outcome === "noop" ? "applied" : "refused",
      reason: code,
      at,
    };
  }
  state.commands.push(file);
  state.commands = state.commands.slice(-2000);
}
