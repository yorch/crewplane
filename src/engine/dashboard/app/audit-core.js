// Pure rules for the Control log view: how outcomes and reason codes read, how
// pages of /api/control-log merge into one ascending list, and the filters.
// No DOM and no network. The server stays the authority on what the log holds:
// a bounded audit trail (the supervisor's latest 200 commands plus an
// append-only history file that reaches further back, see docs/STATUS.md).
import { reasonText } from "./controls-core.js";

/** Entries asked for per request (the server's maximum page). */
export const FETCH = 200;
/**
 * Entries held client-side at most (memory bound). The supervisor's history
 * retains at least {@link HISTORY_MIN}; older entries are paged in on request
 * and the list stops growing here, with a message.
 */
export const KEEP = 2000;
export const HISTORY_MIN = 2000;
export const PAGE = 50;

const OUTCOMES = {
  applied: { label: "Applied", tone: "success", attention: false },
  noop: { label: "No change", tone: "neutral", attention: false },
  refused: { label: "Refused", tone: "danger", attention: true },
  stale: { label: "Out of date", tone: "warning", attention: true },
  invalid: { label: "Not applied", tone: "danger", attention: true },
};
export const OUTCOME_KEYS = Object.keys(OUTCOMES);

export function outcomeInfo(outcome) {
  return Object.hasOwn(OUTCOMES, outcome)
    ? OUTCOMES[outcome]
    : { label: "Unknown", tone: "unknown", attention: true };
}
/** Refused, stale and invalid commands are the ones an operator should look at. */
export const needsAttention = (entry) => outcomeInfo(entry?.outcome).attention;

const SCOPES = {
  instance: "Whole supervisor",
  lane: "Agent",
  task: "Task",
  run: "Run",
};
export const scopeLabel = (scope) => SCOPES[scope] ?? "Not recorded";

/**
 * Plain-language reason. A known code reads as a sentence; an unknown one is
 * shown raw (it is plain text and is only ever rendered through textContent),
 * and a missing one says nothing was recorded.
 */
export function explainReason(entry) {
  const code = typeof entry?.reason === "string" ? entry.reason : null;
  if (!code)
    return { code: null, text: "No reason code was recorded.", known: false };
  const text = reasonText(code, entry.outcome);
  return text
    ? { code, text, known: true }
    : {
        code,
        text: "This reason code is not one the dashboard knows; the raw code is shown.",
        known: false,
      };
}

const validEntry = (item) =>
  typeof item === "object" &&
  item !== null &&
  Number.isSafeInteger(item.seq) &&
  item.seq >= 0;

/** Whether an entry is an operator's answer to an agent that took effect. */
export const isDecision = (entry) =>
  entry?.action === "resolve" && entry.outcome === "applied";
/** The operator's answer in words. */
export const answerText = (decision) =>
  decision.answer === "deny"
    ? "Denied"
    : decision.reason === "FINDINGS_TAKEN_OVER"
      ? "Findings taken over"
      : "Approved";
/** Why there is no question and note to show for an applied decision. */
export function missingDecision(status, entry, model) {
  if (status === "unreadable")
    return "The record of this decision is there but could not be read safely, so it is not shown.";
  const limit = model?.decisions?.limit;
  const older =
    entry.scope === "task" && !entry.lane
      ? " This entry also names no agent, so it was probably recorded by an older Crewplane version, which kept neither."
      : "";
  return `The question and the note of this decision are not recorded. Crewplane keeps them for the newest ${limit ?? "500"} decisions only, and a record that could not be written is missing.${older}`;
}

/** Empty model, before the first answer. */
export const emptyLog = () => ({
  available: null,
  missing: false,
  entries: [],
  latestSeq: null,
  retainedFrom: null,
  retained: null,
  cursor: null,
  /** Older entries than the oldest held exist on the server (and can be loaded). */
  hasOlder: false,
  /** An older page came back empty: nothing more to load whatever the span says. */
  exhausted: false,
  /** The list is at {@link KEEP}: older entries are not loaded any more. */
  capped: false,
  /** What the server said about the history file (`failures`, `readable`), or null. */
  history: null,
  /** How many decision records are kept and how many failed, or null. */
  decisions: null,
});

const olderExist = (entries, retainedFrom, exhausted) =>
  !exhausted &&
  retainedFrom !== null &&
  entries.length > 0 &&
  entries[0].seq > retainedFrom;
const historyOf = (body, previous) =>
  body && typeof body.history === "object" && body.history !== null
    ? {
        failures: Number.isSafeInteger(body.history.failures)
          ? body.history.failures
          : null,
        skipped: Number.isSafeInteger(body.history.skipped)
          ? body.history.skipped
          : null,
        readable: body.history.readable !== false,
        unknown: body.history.unknown === true,
      }
    : (previous?.history ?? null);
const decisionsOf = (body, previous) => {
  const { limit, failures } = body?.decisions ?? {};
  return Number.isSafeInteger(limit)
    ? { limit, failures: Number.isSafeInteger(failures) ? failures : null }
    : (previous?.decisions ?? null);
};
/**
 * The server could not read the history files this time (an unsafe file or a
 * transient fault): what is older than the window is not known, so nothing
 * loaded is trimmed and no reset is inferred from the oldest retained entry.
 */
const olderUnknown = (body) =>
  body?.history?.readable === false || body?.history?.unknown === true;

/**
 * Folds an answer into the model. Without a cursor the answer is the newest
 * window and replaces the list; with one it holds only newer entries and is
 * appended (a repeated seq is replaced, never duplicated). The list stays
 * ascending and bounded: past {@link KEEP} the oldest are dropped (and can be
 * loaded again).
 */
export function mergeLog(previous, body, { replace }) {
  const incoming = (Array.isArray(body?.entries) ? body.entries : []).filter(
    validEntry,
  );
  const base = replace ? [] : previous.entries;
  const bySeq = new Map(base.map((entry) => [entry.seq, entry]));
  for (const entry of incoming) bySeq.set(entry.seq, entry);
  // What the server no longer retains is dropped, not kept as "extra".
  const unknown = olderUnknown(body);
  const from =
    !unknown && Number.isSafeInteger(body?.retainedFrom)
      ? body.retainedFrom
      : null;
  const kept = [...bySeq.values()]
    .filter((entry) => from === null || entry.seq >= from)
    .sort((a, b) => a.seq - b.seq);
  const entries = kept.slice(-KEEP);
  const trimmed = kept.length > entries.length;
  const last = entries.at(-1)?.seq ?? null;
  const cursor = Number.isSafeInteger(body?.nextAfter)
    ? Math.max(body.nextAfter, last ?? 0)
    : last;
  const retainedFrom =
    from !== null
      ? from
      : unknown && !replace && previous.retainedFrom !== null
        ? previous.retainedFrom
        : (entries[0]?.seq ?? null);
  const exhausted = !replace && previous.exhausted && !trimmed;
  return {
    available: body?.available === true,
    // No state file yet: no supervisor has run, which is not a read failure.
    missing: body?.missing === true,
    entries,
    latestSeq: Number.isSafeInteger(body?.latestSeq) ? body.latestSeq : last,
    retainedFrom,
    retained: Number.isSafeInteger(body?.retained) ? body.retained : null,
    cursor,
    exhausted,
    hasOlder: unknown
      ? previous.hasOlder
      : olderExist(entries, retainedFrom, exhausted),
    capped: entries.length >= KEEP,
    history: historyOf(body, previous),
    decisions: decisionsOf(body, previous),
  };
}

/**
 * Folds an older page (`before` answer) in front of what is held. Only entries
 * older than the oldest held are taken, and only as many as fit under
 * {@link KEEP}, nearest first, so the list stays one contiguous run.
 */
export function mergeOlder(previous, body) {
  const oldest = previous.entries[0]?.seq ?? null;
  const incoming = (Array.isArray(body?.entries) ? body.entries : [])
    .filter(validEntry)
    .filter((entry) => oldest === null || entry.seq < oldest)
    .sort((a, b) => a.seq - b.seq);
  const room = Math.max(0, KEEP - previous.entries.length);
  const taken = incoming.slice(Math.max(0, incoming.length - room));
  const entries = [...taken, ...previous.entries];
  const unknown = olderUnknown(body);
  const from =
    !unknown && Number.isSafeInteger(body?.retainedFrom)
      ? body.retainedFrom
      : previous.retainedFrom;
  // An empty page while the history is unreadable proves nothing is older.
  const exhausted = unknown ? previous.exhausted : incoming.length === 0;
  return {
    ...previous,
    entries,
    retainedFrom: from,
    exhausted,
    hasOlder: unknown
      ? previous.hasOlder
      : olderExist(entries, from, exhausted),
    capped: entries.length >= KEEP,
    history: historyOf(body, previous),
  };
}

/** The path for the next read: the newest window at first, then only what is newer. */
export function logPath(model) {
  return model.cursor === null
    ? `/api/control-log?limit=${FETCH}`
    : `/api/control-log?after=${model.cursor}&limit=${FETCH}`;
}
/** The path for the next older page, or null when nothing older can be loaded. */
export function olderPath(model) {
  const oldest = model.entries[0]?.seq;
  if (oldest === undefined || !model.hasOlder || model.capped) return null;
  return `/api/control-log?before=${oldest}&limit=${FETCH}`;
}
/** The path that returns command `seq` as its only entry, if it is available. */
export const seqPath = (seq) =>
  Number.isSafeInteger(seq) && seq >= 0 && seq < 999999999
    ? `/api/control-log?before=${seq + 1}&limit=1`
    : null;

/**
 * Where a `#/audit?seq=N` deep link stands: `held` (in the list), `gone` (older
 * than anything the server retains), `unrecorded` (newer than the log),
 * `lookup` (between: it may be in the history and is fetched on its own) or
 * `unknown` (nothing is known yet).
 */
export function seqStanding(model, seq) {
  if (!model || !Number.isSafeInteger(seq)) return "unknown";
  if (model.entries.some((entry) => entry.seq === seq)) return "held";
  if (model.latestSeq !== null && seq > model.latestSeq) return "unrecorded";
  const oldest = model.entries[0]?.seq;
  if (oldest === undefined) return "unknown";
  // Inside the held run (a hole), before what the server retains, or with
  // nothing older to load: the command is not there.
  if (seq > oldest) return "gone";
  if (model.retainedFrom !== null && seq < model.retainedFrom) return "gone";
  return model.hasOlder ? "lookup" : "gone";
}

/**
 * Whether the log is no longer the one the held entries came from, so it must
 * be read again from the start. A cursor read only returns newer entries, so a
 * reset is recognised from what the answer says about the log itself:
 * - the latest sequence is behind the cursor (restarted and not yet past it);
 * - the oldest retained sequence is beyond the cursor + 1 (entries were lost
 *   unseen: a gap), or before the oldest entry held while everything retained
 *   was held (older than anything read: another log; when older entries were
 *   known to exist, an older oldest is expected);
 * - the entry the server holds at the cursor or at its oldest retained
 *   sequence has a different id than the one held (restarted and grew past the
 *   cursor, which sequence numbers alone cannot show).
 */
export function logWasReset(model, body) {
  if (model.cursor === null) return false;
  if (Number.isSafeInteger(body?.latestSeq) && body.latestSeq < model.cursor)
    return true;
  // The oldest retained entry says nothing while the history is unreadable.
  const from = olderUnknown(body) ? null : body?.retainedFrom;
  if (Number.isSafeInteger(from)) {
    if (from > model.cursor + 1) return true;
    const oldest = model.entries[0]?.seq;
    if (oldest !== undefined && from < oldest && !model.hasOlder) return true;
    if (typeof body.retainedFromId === "string") {
      const held = model.entries.find((entry) => entry.seq === from);
      if (typeof held?.id === "string" && held.id !== body.retainedFromId)
        return true;
    }
  }
  if (typeof body?.afterId === "string") {
    const held = model.entries.find((entry) => entry.seq === model.cursor);
    if (typeof held?.id === "string" && held.id !== body.afterId) return true;
  }
  return false;
}

/** Filters (all optional, exact match) newest first. */
export function filterEntries(entries, params = {}) {
  return entries
    .filter(
      (entry) =>
        (!params.outcome || entry.outcome === params.outcome) &&
        (!params.issuer || entry.issuer === params.issuer) &&
        (!params.lane ||
          entry.lane === params.lane ||
          entry.target === params.lane),
    )
    .sort((a, b) => b.seq - a.seq);
}
export const distinct = (entries, key) =>
  [
    ...new Set(
      entries
        .map((entry) => entry[key])
        .filter((value) => typeof value === "string" && value),
    ),
  ].sort();
export const laneChoices = (entries) =>
  [
    ...new Set(
      entries.flatMap((entry) =>
        [entry.lane, entry.scope === "lane" ? entry.target : null].filter(
          (value) => typeof value === "string" && value,
        ),
      ),
    ),
  ].sort();

export function outcomeCounts(entries) {
  const counts = Object.fromEntries(OUTCOME_KEYS.map((key) => [key, 0]));
  let unknown = 0;
  for (const entry of entries)
    if (Object.hasOwn(counts, entry.outcome)) counts[entry.outcome] += 1;
    else unknown += 1;
  return {
    ...counts,
    unknown,
    attention: entries.filter(needsAttention).length,
  };
}

/** What the log can and cannot tell the operator about its own completeness. */
export function retentionNote(model) {
  if (model.missing) return null;
  if (model.available === false)
    return "The supervisor state could not be read, so no log is available.";
  if (!model.entries.length) return null;
  const first = model.retainedFrom;
  let note = `The supervisor keeps a history of at least ${HISTORY_MIN.toLocaleString("en-US")} commands, within 4 MiB on disk${
    first !== null && first > 1
      ? `; entries before #${first} are no longer retained`
      : ""
  }. This is an audit trail of recent commands, not a complete history.`;
  const failures = model.history?.failures;
  if (Number.isSafeInteger(failures) && failures > 0)
    note += ` The history file could not be updated ${failures} ${failures === 1 ? "time" : "times"} since the supervisor started, so some older commands may be missing.`;
  const lost = model.decisions?.failures;
  if (Number.isSafeInteger(lost) && lost > 0)
    note += ` The decision history could not be updated ${lost} ${lost === 1 ? "time" : "times"} since the supervisor started, so the question and note of some decisions may be missing.`;
  if (model.history?.unknown === true)
    note +=
      " Older commands are temporarily unreadable (a file error); what is already loaded is kept and they will be shown again when it clears.";
  else if (model.history?.readable === false)
    note +=
      " The history file could not be read safely, so only the latest commands in the supervisor state are shown.";
  const skipped = model.history?.skipped;
  if (Number.isSafeInteger(skipped) && skipped > 0)
    note += ` ${skipped} ${skipped === 1 ? "command was" : "commands were"} too long to record in the history file and ${skipped === 1 ? "is" : "are"} shown only while in the supervisor state.`;
  if (model.capped)
    note += ` Showing the newest ${KEEP.toLocaleString("en-US")} commands; older ones are not loaded.`;
  return note;
}

/** Links an entry offers to other views (only for ids the entry itself names). */
export function entryLinks(entry) {
  const links = [];
  if (entry.lane) links.push({ view: "agents", params: { agent: entry.lane } });
  if (entry.task) links.push({ view: "tasks", params: { task: entry.task } });
  if (entry.run) links.push({ view: "runs", params: { run: entry.run } });
  return links;
}
