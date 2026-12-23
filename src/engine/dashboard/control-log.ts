import type { State } from "../../contracts.ts";
import {
  type HistoryRead,
  type HistoryRequest,
  historyMinEntries,
  readControlHistory,
} from "../control-history.ts";
import {
  type DecisionRead,
  decisionLimits,
  type KeptText,
  keptText,
} from "../decision-history.ts";
import { clean, count, instant, isUuid } from "./sanitize.ts";

export const controlLogDefaultLimit = 50;
export const controlLogMaxLimit = 200;
const outcomes = ["applied", "noop", "refused", "stale", "invalid"] as const;
const scopes = ["instance", "lane", "task", "run"] as const;

export interface ControlLogQuery {
  limit: number;
  after: number | null;
  before: number | null;
}

/** Strict parameter parsing: unknown names and malformed or oversized values are rejected (null). */
export function parseControlLogQuery(
  params: URLSearchParams,
): ControlLogQuery | null {
  for (const key of params.keys())
    if (key !== "limit" && key !== "after" && key !== "before") return null;
  for (const key of ["limit", "after", "before"])
    if (params.getAll(key).length > 1) return null;
  const rawLimit = params.get("limit");
  const rawAfter = params.get("after");
  const rawBefore = params.get("before");
  if (rawLimit !== null && !/^\d{1,3}$/.test(rawLimit)) return null;
  if (rawAfter !== null && !/^\d{1,9}$/.test(rawAfter)) return null;
  if (rawBefore !== null && !/^\d{1,9}$/.test(rawBefore)) return null;
  // One direction at a time: a page is either newer or older than a cursor.
  if (rawAfter !== null && rawBefore !== null) return null;
  const limit = rawLimit === null ? controlLogDefaultLimit : Number(rawLimit);
  if (limit < 1 || limit > controlLogMaxLimit) return null;
  return {
    limit,
    after: rawAfter === null ? null : Number(rawAfter),
    before: rawBefore === null ? null : Number(rawBefore),
  };
}

/** Allowlisted projection of one persisted entry, or null when it has no sequence. */
function project(item: unknown) {
  const raw = item as Record<string, unknown> | null;
  const seq = count(raw?.seq);
  if (seq === null || typeof raw !== "object" || raw === null) return null;
  const scope = scopes.find((s) => s === raw.scope) ?? null;
  const target = clean(raw.target, 128);
  const outcome = outcomes.find((o) => o === raw.outcome) ?? "invalid";
  return {
    id:
      typeof raw.id === "string" && /^[a-f0-9-]{36}$/.test(raw.id)
        ? raw.id
        : null,
    seq,
    at: instant(raw.at),
    issuer: clean(raw.issuer, 64),
    action: clean(raw.action, 32),
    scope,
    target,
    // Older releases did not record the agent of a task-scoped command.
    lane:
      scope === "lane"
        ? target
        : scope === "task"
          ? clean(raw.lane, 128)
          : null,
    task: scope === "task" ? target : null,
    run: scope === "run" ? target : null,
    outcome,
    reason: clean(raw.code, 96),
  };
}

/** The one parameter of the decision route, or null for any other request. */
export function parseDecisionQuery(params: URLSearchParams): string | null {
  const [id, ...more] = params.getAll("id");
  return [...params.keys()].every((key) => key === "id") &&
    id !== undefined &&
    !more.length &&
    isUuid(id)
    ? id
    : null;
}
const projectText = (kept: KeptText) => {
  const { text, cut } = keptText(kept.text);
  return { text, cut: cut || kept.cut };
};
/** Allowlisted projection of one decision record, sanitized again. */
export function decisionView(id: string, read: DecisionRead) {
  const record = read.status === "recorded" ? read.record : null;
  return {
    version: 1,
    id,
    status: read.status,
    decision: record && {
      at: instant(record.at),
      issuer: clean(record.issuer, 64),
      lane: clean(record.lane, 128),
      task: clean(record.task, 128),
      run: clean(record.runId, 64),
      pauseId: clean(record.pauseId, 64),
      answer: record.resolution,
      reason: clean(record.code, 96),
      advisory: record.advisory === true,
      question: record.question && projectText(record.question),
      note: projectText(record.note),
    },
  };
}

type Entry = NonNullable<ReturnType<typeof project>>;

export type HistoryReader = (
  request: HistoryRequest | null,
) => Promise<HistoryRead>;
const noHistory: HistoryReader = async () => ({
  entries: [],
  oldest: null,
  readable: true,
  unknown: false,
});
/** Reads the history files of one control directory (read-only, bounded). */
export const historyReaderFor =
  (directory: string): HistoryReader =>
  (request) =>
    readControlHistory(directory, request);

/**
 * Allowlisted projection of the control log: the authoritative in-state window
 * (`state.controlLog`, the latest 200 entries) merged by `seq` with the
 * append-only history file, which reaches further back. Entries are ascending
 * by `seq`. Without a cursor the newest `limit` entries are returned; with
 * `after`, the first `limit` entries newer than that sequence; with `before`,
 * the newest `limit` entries older than it. The window wins over a history
 * line with the same `seq`. While the window starts after #1, EVERY request
 * opens up to 4 history files and probes each head (at most 4 KiB per file) to
 * find the oldest retained entry; entries are read only when the window cannot
 * answer, and then at most 1 MiB in total, whatever the file sizes.
 * `retainedFrom` is the oldest sequence actually available (history or window).
 */
export async function controlLogView(
  state: State | null,
  query: ControlLogQuery,
  readHistory: HistoryReader = noHistory,
  missing = false,
) {
  const windowEntries = (
    Array.isArray(state?.controlLog) ? state.controlLog : []
  )
    .flatMap((item) => project(item) ?? [])
    .sort((a, b) => a.seq - b.seq);
  const first = windowEntries[0]?.seq ?? null;
  const latest = count(state?.controlSeq) ?? windowEntries.at(-1)?.seq ?? null;
  const limit = query.limit;
  // History can only hold what is older than the window.
  const canHaveHistory = state !== null && first !== null && first > 1;
  const inWindowBefore =
    query.before === null
      ? windowEntries.length
      : windowEntries.filter((e) => e.seq < (query.before as number)).length;
  const needEntries =
    canHaveHistory &&
    (query.after !== null ? query.after < first - 1 : inWindowBefore < limit);
  const request: HistoryRequest | null = !needEntries
    ? null
    : query.after !== null
      ? { mode: "after", seq: query.after, want: limit + 1 }
      : {
          mode: "before",
          seq: query.before ?? Number.MAX_SAFE_INTEGER,
          want: limit,
        };
  const history: HistoryRead = canHaveHistory
    ? await readHistory(request).catch(() => ({
        entries: [],
        oldest: null,
        readable: false,
        unknown: true,
      }))
    : { entries: [], oldest: null, readable: true, unknown: false };
  const bySeq = new Map<number, Entry>();
  for (const item of history.entries) {
    const entry = project(item);
    // The state is authoritative: a line ahead of it (a restored older
    // state.json before the supervisor has cleaned up) is not shown.
    if (entry && (latest === null || entry.seq <= latest))
      bySeq.set(entry.seq, entry);
  }
  for (const entry of windowEntries) bySeq.set(entry.seq, entry);
  const entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const oldest = project(history.oldest);
  const fromHistory = oldest !== null && (first === null || oldest.seq < first);
  // A transient read fault leaves what is older than the window unknown: say
  // so (null), never "the window is all there is".
  const unknown = history.unknown && canHaveHistory;
  const retainedFrom = unknown ? null : fromHistory ? oldest.seq : first;
  const retainedFromId = unknown
    ? null
    : fromHistory
      ? oldest.id
      : (windowEntries[0]?.id ?? null);
  const newer =
    query.after === null
      ? entries
      : entries.filter((entry) => entry.seq > (query.after as number));
  const older =
    query.before === null
      ? entries
      : entries.filter((entry) => entry.seq < (query.before as number));
  const page =
    query.after !== null ? newer.slice(0, limit) : older.slice(-limit);
  const last = page.at(-1)?.seq ?? query.after;
  // One entry is recorded per sequence number, so the span is the count unless
  // an append failed (`history.failures`); without readable history it is the window.
  const span =
    latest !== null && retainedFrom !== null && fromHistory && !unknown
      ? Math.max(0, latest - retainedFrom + 1)
      : 0;
  return {
    version: 1,
    available: state !== null,
    /** True when there is no state yet (no supervisor has run), not a read failure. */
    missing: state === null && missing,
    entries: page,
    latestSeq: latest,
    /** The oldest sequence actually available (history file or in-state window). */
    retainedFrom,
    /** Id of the oldest available entry, so a client can tell a reset log from a pruned one. */
    retainedFromId,
    /** Id of the entry at `after` when it is still available (a restarted log has other ids). */
    afterId:
      query.after === null
        ? null
        : (entries.find((entry) => entry.seq === query.after)?.id ?? null),
    /** Entries available: the sequence span when history reaches back, else the window. */
    retained: Math.max(span, windowEntries.length),
    hasMore: query.after === null ? false : newer.length > page.length,
    nextAfter: last ?? null,
    /** Pass as `before` for the next older page; null for an empty page. */
    nextBefore: page[0]?.seq ?? null,
    /** Whether entries older than this page are available. */
    hasOlder:
      page.length > 0 &&
      !unknown &&
      retainedFrom !== null &&
      (page[0]?.seq ?? 0) > retainedFrom,
    history: {
      /** False when a history file exists but could not be read (unsafe, or a transient fault). */
      readable: history.readable,
      /**
       * True when a transient fault left older entries neither present nor gone:
       * `retainedFrom` is then null and a client must keep what it holds.
       */
      unknown,
      /** Entries too long to record in the history, never written since the supervisor started (null: none). */
      skipped: count(state?.controlHistory?.skipped) ?? null,
      /** Append failures since the supervisor started (null: none). */
      failures: count(state?.controlHistory?.failures) ?? null,
      /** Entries the history is sized to hold at least. */
      retentionMin: historyMinEntries,
    },
    decisions: {
      /** Decision records kept at most. */
      limit: decisionLimits.records,
      /** Failures to keep one since the supervisor started (null: none). */
      failures: count(state?.decisionHistory?.failures),
    },
  };
}
