import type { ScheduleResult } from "./engine/fair-scheduler.ts";
import type { Harness, LaneHarness } from "./engine/harness.ts";
import type { LoadedScheduling } from "./engine/scheduling.ts";
export type Lane = string;
export interface Config {
  coordinator?: string;
  reviewers?: string[];
  reviewerRoles?: Record<string, import("./project.ts").ReviewerRole>;
  version: 1;
  root: string;
  binary: string;
  binaries?: Partial<Record<Harness, string>>;
  allowedTasks: string[];
  maxParallel: number;
  intervalSeconds: number;
  maxRunMinutes: number;
  maxRunsPerHour: number;
  confirmedStoppedAt: string;
  lanes: Record<Lane, LaneHarness & { enabled: boolean }>;
}
export interface RecordState {
  key: string;
  lane: Lane;
  task: string | null;
  cwd: string;
  sessionId?: string;
  harness?: Harness;
  sessionEpoch?: string;
  observedModel?: string;
  runId?: string;
  traceLimited?: boolean;
  status: "running" | "idle" | "paused";
  reason: string;
  summary?: string;
  pid?: number;
  processGroupId?: number;
  cleanupUnverified?: boolean;
  inputTokensKnown?: boolean;
  outputTokensKnown?: boolean;
  permissionDenials?: number;
  permissionDenialsKnown?: boolean;
  /** What the latest run itself cost, when its harness's report shows it. */
  reportedCostUsd?: number;
  costKnown?: boolean;
  /** The last run added to the cost totals; saved together with them. */
  costRun?: string;
  sessionCost?: SessionCost;
  lastSessionReset?: {
    at: string;
    previousSessionId: string;
    note: string;
  };
  seen: string[];
  seenMessagesThrough?: string;
  seenMessagesAtBoundary?: string[];
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number;
  /** Set when a signal ended the run; `exitCode` is then 1. */
  exitSignal?: string;
  /** Private error output of the failed run, relative to the control directory. */
  failureLog?: string;
  runs: number[];
  progress?: string;
  noProgress: number;
  waitingForEvent?: boolean;
  finalState?: "working" | "waiting" | "ready" | "needs_operator";
  pauseKind?: "failure" | "operator" | "decision" | "no-progress";
  pauseId?: string;
  /**
   * The operator took over the findings of this no-tools review, so its request
   * is served although nobody answered it. Holds only while `runId` is still the
   * record's latest run.
   */
  takenOver?: { requestId: string; runId: string };
  cancelRequested?: boolean;
  /**
   * The run the operator cancelled. Its pause stays a `failure`, which older
   * versions know how to retry; it says something only while it is `runId`.
   */
  cancelledRun?: string;
  /** Operator notes the running turn was given; queued again unless it completes. */
  deliveredNotes?: string[];
  inputTokens: number;
  outputTokens: number;
}
export interface ControlLogEntry {
  id: string;
  seq: number;
  action: string;
  scope: "instance" | "lane" | "task" | "run";
  target: string | null;
  outcome: "applied" | "noop" | "refused" | "stale" | "invalid";
  code: string;
  at: string;
  issuer: string | null;
  /** The agent of a task-scoped command; absent in entries of older releases. */
  lane?: string;
}
/** What the records retired from a lane had reported, so that totals never go down. */
export interface RetiredUsage {
  records: number;
  input: number;
  /** How many of the records reported it; the others are unknown, not zero. */
  inputRecords: number;
  output: number;
  outputRecords: number;
  /** Records that had reported a cost. The amounts are in `costs`, if counted. */
  costRecords: number;
}
/** The cost a native session has saved, from which its next run counts on. */
export interface SessionCost {
  sessionId: string;
  /** Null when the session is older than the totals and its cost unknown. */
  microUsd: number | null;
  /** The harness continues from exactly this amount, not at most from it. */
  exact: boolean;
  models?: Record<string, number>;
}
export interface CostTally {
  runs: number;
  /** Runs that reported a cost. */
  reported: number;
  /** Of those, runs whose amount is counted only in part, or not at all. */
  partial: number;
  /** Whole millionths of a dollar. */
  microUsd: number;
}
export interface CostModel extends CostTally {
  harness: Harness | null;
  model: string | null;
  /** `several`: the run's report could not be split over its models. */
  source: "observed" | "configured" | "unknown" | "several" | "other";
}
export interface LaneCosts extends CostTally {
  models: CostModel[];
}
/** Lasting totals of the cost harnesses reported, for runs ended since `since`. */
export interface CostTotals {
  since: string;
  lanes: Record<Lane, LaneCosts>;
  /** Agents beyond the bound. */
  other?: LaneCosts;
}
export interface State {
  version: 1 | 2;
  running: boolean;
  /** Release that owns this state; absent on states written by older builds. */
  supervisorVersion?: string;
  generation?: string;
  checkedAt: string;
  pid: number;
  draining: boolean;
  /** Set when the board or scheduling input was unusable; cleared by the next clean evaluation. */
  schedulingError?: {
    code: string;
    at: string;
    taskIds?: string[];
    /** Bounded cause, e.g. which board record could not be read. */
    detail?: string;
  } | null;
  held: Lane[];
  commands: string[];
  records: Record<string, RecordState>;
  retiredRuns?: Partial<Record<Lane, number[]>>;
  /** Absent in states of earlier versions, which did not count what they retired. */
  retiredUsage?: Partial<Record<Lane, RetiredUsage>>;
  /** Absent in states of versions that did not add costs up. */
  costs?: CostTotals;
  notices: Partial<Record<Lane, string[]>>;
  instanceHeld?: boolean;
  laneRev?: Partial<Record<Lane, number>>;
  controlSeq?: number;
  controlLog?: ControlLogEntry[];
  /** Control history append failures since this supervisor started; absent when none. */
  controlHistory?: {
    failures: number;
    /** Entries too long for a history line, never written (absent in older states). */
    skipped?: number;
    lastFailureAt: string;
    lastCode: string;
  };
  /** Decision history failures since this supervisor started; absent when none. */
  decisionHistory?: {
    failures: number;
    lastFailureAt: string;
    lastCode: string;
  };
  controlOutcome?: Partial<
    Record<
      Lane,
      {
        action: string;
        outcome: "applied" | "refused";
        reason: string;
        at: string;
      }
    >
  >;
  attention?: {
    oldestUnhandledAt: number | null;
    planningSince: number | null;
    backlog: number;
    oldestReadyAt?: number | null;
    /** The task `oldestReadyAt` is about. */
    oldestReadyTask?: string;
  };
  noticeQueuedAt?: Partial<Record<Lane, string>>;
  scheduling?: LoadedScheduling;
  queue?: ScheduleResult;
  planning?: { event: string; taskIds: string[]; needed: boolean } | null;
  configReload?: {
    outcome: "applied" | "unchanged" | "invalid" | "deferred";
    errorCode: string | null;
    evaluatedAt: string;
  };
}
export interface Work {
  lane: Lane;
  key: string;
  task: string | null;
  events: string[];
  reason: string;
}

export interface Message {
  reviewCommit?: string;
  assignmentId?: string;
  id: string;
  at: string;
  from: string;
  to: string;
  kind: string;
  task: string | null;
  replyTo: string | null;
  text: string;
  /** Present (true) only when the dashboard shortened `text`; read it whole with `GET /api/messages?id=`. */
  textTruncated?: boolean;
  /** Present (true) only when the dashboard cut a metadata field (from, to, kind, task, replyTo, reviewCommit, assignmentId) to its byte limit. */
  metaTruncated?: boolean;
}
export interface LiveTask {
  scope?: { version: 1; paths: string[] } | null;
  scheduling?: import("./engine/fair-scheduler.ts").Metadata | null;
  task: string;
  assignment: {
    id?: string;
    owner: string;
    baseCommit: string;
    at: string;
    text: string;
  };
  claim: { branch: string; worktree: string; at: string } | null;
  status: {
    state: string;
    text: string;
    at: string;
    commit: string | null;
    checkpointed?: boolean;
    revisionRequestId?: string;
    revisionCommit?: string;
  } | null;
  accepted: {
    commit: string;
    sourceCommit?: string;
    at: string;
    text: string;
  } | null;
}
export interface Board {
  store: string;
  tasks: LiveTask[];
  messages: Message[];
  unanswered: Message[];
}
