import type { Message } from "../../contracts.ts";

/**
 * Bounded view of the board's message list for the dashboard.
 *
 * `snapshot.messages` used to be the whole board, so a board of roughly 20,000
 * messages exceeded the 8 MiB event cap. The snapshot now carries only a safe
 * subset (newest, everything still actionable, and the threads and assignments
 * that give those context) plus exact aggregates computed over the full board
 * before bounding; older history is paged through `GET /api/messages`.
 */

/** Newest messages always carried by the snapshot. */
export const MESSAGE_WINDOW_NEWEST = 500;
/** Open questions/requests carried (newest first when more are open). */
export const MESSAGE_OPEN_CAP = 1000;
/** Most messages taken from any one thread. */
export const MESSAGE_THREAD_CAP = 200;
/** Most messages added beyond the newest and the open ones (threads, assignments). */
export const MESSAGE_EXTRA_CAP = 2000;
/** Most messages taken per current assignment. */
export const MESSAGE_ASSIGNMENT_CAP = 20;
/** Longest message body the snapshot and paging carry; longer text is cut (the board file is untouched). */
export const MESSAGE_TEXT_MAX = 20000;
/** Largest message file, in bytes, the dashboard reads: a bigger file is not read (the snapshot and the paging reader both skip it). */
export const MESSAGE_FILE_MAX = 1024 * 1024;
/**
 * The ONE rule for which message files the dashboard reads, applied by the
 * snapshot (from one directory listing and a stat of each file) and by the
 * paging reader (from the open handle) alike, so their totals agree:
 *
 * - the entry is a regular file (never a symbolic link or anything special);
 * - its size in BYTES on disk is at most MESSAGE_FILE_MAX;
 * - its name is `<id>.json` for the id the record carries (the board's own
 *   store convention; a record under another name is not what a walk or
 *   `?id=` can reach).
 *
 * `bytes` is null when the size is not known (then only the other parts apply).
 * Core's reader follows links and reads any size, so this is deliberately
 * stricter: what it leaves out is counted (`messagesUnreadable`), never hidden.
 */
export function readableMessageFile(file: {
  name: string;
  id: unknown;
  bytes: number | null;
  isRegular: boolean;
}): boolean {
  if (!file.isRegular) return false;
  if (file.bytes !== null && file.bytes > MESSAGE_FILE_MAX) return false;
  return typeof file.id === "string" && file.name === `${file.id}.json`;
}
/**
 * A record's size in bytes when no file size is known: the JSON a plain record
 * takes, estimated without serializing the usual case (a record of short
 * strings) and measured for real once the estimate passes
 * MESSAGE_ESTIMATE_EXACT_FROM (one UTF-16 unit is at most 6 bytes of JSON, a
 * control character, so below that threshold a record cannot reach 1 MiB).
 */
export const MESSAGE_ESTIMATE_EXACT_FROM = Math.floor((1024 * 1024) / 6);
export function recordBytes(raw: unknown): number {
  if (typeof raw !== "object" || raw === null) return 0;
  let bytes = 2;
  for (const [key, value] of Object.entries(raw)) {
    bytes += key.length + 6;
    if (typeof value === "string") bytes += value.length;
    else if (typeof value === "object" && value !== null)
      bytes += JSON.stringify(value).length;
    else bytes += 8;
  }
  return bytes > MESSAGE_ESTIMATE_EXACT_FROM
    ? Buffer.byteLength(JSON.stringify(raw))
    : bytes;
}
/** The board's own limit on a message body: `GET /api/messages?id=` can return all of it. */
export const MESSAGE_FULL_MAX = 32768;
/**
 * Message text the snapshot window may carry in total (both `messages` and the
 * `unanswered` copies count). Beyond it, text is shortened (and flagged
 * `textTruncated`) step by step until it fits: non-actionable messages to
 * 2,000 characters, then to 500; then actionable ones (open, or on a current
 * assignment) to 8,000, 4,000 and 2,000; then both further down to the last
 * step (100 and 200 characters), which fits the budget even for 3-byte
 * characters, so the window's text never exceeds the budget.
 */
export const WINDOW_TEXT_BUDGET = 2 * 1024 * 1024;
export const WINDOW_CUTS: readonly (readonly [number, number])[] = [
  [MESSAGE_TEXT_MAX, MESSAGE_TEXT_MAX],
  [2000, MESSAGE_TEXT_MAX],
  [500, MESSAGE_TEXT_MAX],
  [500, 8000],
  [500, 4000],
  [500, 2000],
  [200, 1000],
  [100, 500],
  [100, 200],
];
/** Most distinct kinds / tasks / agents reported in the aggregates. */
export const MESSAGE_COUNT_KEYS = 64;
export const MESSAGE_TASK_COUNT_KEYS = 2000;
export const MESSAGE_AGENT_COUNT_KEYS = 256;
/** Messages per `/api/messages` page. */
export const MESSAGES_PAGE_DEFAULT = 50;
export const MESSAGES_PAGE_MAX = 100;

const uuid = /^[a-f0-9-]{36}$/;
export const messageIdPattern = uuid;

// C0 and C1 control characters except tab and newline: the data rule says
// strings are stripped, and JSON would otherwise escape each as six bytes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point.
const controls = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** A surrogate without its pair (JSON would escape it as six bytes). */
const lone =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * A fresh copy of a string. `String.slice` keeps the whole original alive in
 * both V8 and JavaScriptCore, so a cut of a 32 KiB body would pin all of it;
 * a round trip through UTF-8 bytes allocates exactly the cut text.
 */
export const detach = (value: string): string =>
  value.length === 0 ? value : Buffer.from(value, "utf8").toString("utf8");
/** `value` cut to `max` characters (never inside a surrogate pair), detached. */
export function cutText(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return detach(value.slice(0, end));
}

const text = (value: unknown, max: number): string | null =>
  typeof value === "string"
    ? cutText(value.replace(controls, ""), max).replace(lone, "\ufffd")
    : null;
/** `value` cut to at most `max` UTF-8 bytes at a character boundary (a fresh string). */
export function cutBytes(value: string, max: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= max) return value;
  let end = max;
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}
/**
 * Longest metadata field the snapshot and paging carry, in UTF-8 bytes. A
 * character is up to 3 bytes (and a quote 2 in JSON), so a field limited only
 * in characters could cost 192 bytes at 64 characters; with 4,500 hand-written
 * records that put the snapshot at 9.9 MiB. Real values are ASCII ids written
 * by the CLI and far shorter; a longer one is cut and the message is flagged
 * `metaTruncated`.
 */
export const META_BYTES = {
  from: 64,
  to: 64,
  kind: 32,
  task: 96,
  replyTo: 64,
  reviewCommit: 64,
  assignmentId: 64,
} as const;

const validAt = (at: string) =>
  at.length <= 40 && !at.includes("|") && Number.isFinite(Date.parse(at));

/**
 * The one projection used by the snapshot and `/api/messages`: only the known
 * string fields, bounded and stripped of control characters; anything else in
 * the stored file is dropped. `textTruncated` is set when the body was cut to
 * `max`. Returns null for a record that is not a message (including one whose
 * id or time the paging cursor could not carry).
 */
export function projectMessage(
  raw: unknown,
  max = MESSAGE_TEXT_MAX,
): Message | null {
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const id = text(m.id, 64);
  const at = text(m.at, 41);
  // The same rule the paging cursor applies, so nothing a walk cannot reach is
  // ever counted: a message needs a UUID-shaped id and a parseable time.
  if (!id || !uuid.test(id) || at === null || !validAt(at)) return null;
  const body = typeof m.text === "string" ? m.text.replace(controls, "") : "";
  let metaTruncated = false;
  const meta = (value: unknown, max: number): string | null => {
    if (typeof value !== "string") return null;
    const stripped = value.replace(controls, "");
    const cut = cutBytes(cutText(stripped, max), max).replace(lone, "\ufffd");
    if (cut.length < stripped.length) metaTruncated = true;
    return cut;
  };
  const out: Message = {
    id,
    at,
    from: meta(m.from, META_BYTES.from) ?? "",
    to: meta(m.to, META_BYTES.to) ?? "",
    kind: meta(m.kind, META_BYTES.kind) ?? "",
    task: meta(m.task, META_BYTES.task),
    replyTo: meta(m.replyTo, META_BYTES.replyTo),
    text: text(body, max) ?? "",
  };
  if (body.length > max) out.textTruncated = true;
  const review = meta(m.reviewCommit, META_BYTES.reviewCommit);
  if (review) out.reviewCommit = review;
  const assignment = meta(m.assignmentId, META_BYTES.assignmentId);
  if (assignment) out.assignmentId = assignment;
  if (metaTruncated) out.metaTruncated = true;
  return out;
}

/** The order the board and the paging cursor share (oldest first). */
export const compareMessages = (a: Message, b: Message) =>
  a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

interface ThreadIndex {
  byId: Map<string, Message>;
  children: Map<string, Message[]>;
}
function indexThreads(all: readonly Message[]): ThreadIndex {
  const byId = new Map<string, Message>();
  const children = new Map<string, Message[]>();
  for (const message of all) {
    byId.set(message.id, message);
    if (!message.replyTo) continue;
    const list = children.get(message.replyTo);
    if (list) list.push(message);
    else children.set(message.replyTo, [message]);
  }
  return { byId, children };
}
function rootOf(index: ThreadIndex, message: Message): Message {
  const seen = new Set<string>();
  let current = message;
  while (current.replyTo && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = index.byId.get(current.replyTo);
    if (!parent) break;
    current = parent;
  }
  return current;
}
/** Pre-order members of the thread rooted at `root`, at most `cap` of them. */
function collectThread(
  index: ThreadIndex,
  root: Message,
  cap: number,
): { members: Message[]; truncated: boolean } {
  const members: Message[] = [];
  const visited = new Set<string>();
  const stack = [root];
  let truncated = false;
  while (stack.length) {
    const next = stack.pop() as Message;
    if (visited.has(next.id)) continue;
    visited.add(next.id);
    if (members.length >= cap) {
      truncated = true;
      break;
    }
    members.push(next);
    const kids = index.children.get(next.id) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i] as Message);
  }
  return { members, truncated };
}

export interface MessageCounts {
  /** Every message on the board. */
  total: number;
  /** Questions and requests with no answer: the board's "unanswered" list. */
  unanswered: number;
  openQuestions: number;
  openRequests: number;
  /** How many of the unanswered ones the snapshot carries in `unanswered`. */
  unansweredIncluded: number;
  byKind: Record<string, number>;
  /** Messages per task id (at most MESSAGE_TASK_COUNT_KEYS tasks). */
  byTask: Record<string, number>;
  byTaskTruncated: boolean;
  /** Open questions and requests per task id (same bound as byTask). */
  openByTask: Record<string, number>;
  openByTaskTruncated: boolean;
  /** Messages sent or received per agent id (at most MESSAGE_AGENT_COUNT_KEYS agents). */
  byAgent: Record<string, number>;
  byAgentTruncated: boolean;
}
export interface MessageWindow {
  messages: Message[];
  /** The unanswered messages carried (newest MESSAGE_OPEN_CAP). */
  unanswered: Message[];
  messagesTotal: number;
  messagesIncluded: number;
  messagesTruncated: boolean;
  /** How many carried messages have shortened text (`textTruncated`). */
  messagesShortened: number;
  /** Where older paging starts: the oldest of the newest window; null when nothing is cut. */
  messagesCursor: string | null;
  messageCounts: MessageCounts;
}

/** The `limit` most frequent keys of `counts`, most first, as a plain record. */
function topCounts(counts: Map<string, number>, limit: number) {
  const entries = [...counts].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const out: Record<string, number> = Object.create(null);
  for (const [key, n] of entries.slice(0, limit)) out[key] = n;
  return { counts: { ...out }, truncated: entries.length > limit };
}

/** Aggregates over the whole board: computed before any bounding. */
export function countMessages(
  all: readonly Message[],
  unanswered: readonly Message[],
  included = unanswered.length,
): MessageCounts {
  const byKind = new Map<string, number>();
  const byTask = new Map<string, number>();
  const byAgent = new Map<string, number>();
  const openByTask = new Map<string, number>();
  for (const message of all) {
    byKind.set(message.kind, (byKind.get(message.kind) ?? 0) + 1);
    if (message.task)
      byTask.set(message.task, (byTask.get(message.task) ?? 0) + 1);
    for (const agent of new Set([message.from, message.to]))
      if (agent) byAgent.set(agent, (byAgent.get(agent) ?? 0) + 1);
  }
  for (const message of unanswered)
    if (message.task)
      openByTask.set(message.task, (openByTask.get(message.task) ?? 0) + 1);
  const kinds: Record<string, number> = Object.create(null);
  let other = 0;
  for (const [kind, n] of [...byKind].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )) {
    if (Object.keys(kinds).length < MESSAGE_COUNT_KEYS) kinds[kind] = n;
    else other += n;
  }
  if (other) kinds.other = (kinds.other ?? 0) + other;
  const tasks = topCounts(byTask, MESSAGE_TASK_COUNT_KEYS);
  const openTasks = topCounts(openByTask, MESSAGE_TASK_COUNT_KEYS);
  const agents = topCounts(byAgent, MESSAGE_AGENT_COUNT_KEYS);
  return {
    total: all.length,
    unanswered: unanswered.length,
    openQuestions: unanswered.filter((m) => m.kind === "question").length,
    openRequests: unanswered.filter((m) => m.kind === "request").length,
    unansweredIncluded: Math.min(included, unanswered.length),
    byKind: { ...kinds },
    byTask: tasks.counts,
    byTaskTruncated: tasks.truncated,
    openByTask: openTasks.counts,
    openByTaskTruncated: openTasks.truncated,
    byAgent: agents.counts,
    byAgentTruncated: agents.truncated,
  };
}

/** Bytes `value` takes inside a JSON string (quotes not counted). */
const jsonBytes = (value: string) =>
  Buffer.byteLength(JSON.stringify(value)) - 2;

/**
 * Brings the window's message text under WINDOW_TEXT_BUDGET by shortening
 * (see WINDOW_CUTS), flagging each shortened message `textTruncated`.
 * `open` messages are counted twice (they are also listed in `unanswered`).
 * Returns replacements by id; untouched messages are not in the map.
 */
function fitText(
  messages: readonly Message[],
  openIds: ReadonlySet<string>,
  actionable: ReadonlySet<string>,
  budget: number,
): Map<string, Message> {
  const longest = messages.reduce((n, m) => Math.max(n, m.text.length), 0);
  const worst = messages.length * 2 * Math.min(longest, MESSAGE_TEXT_MAX) * 3;
  const replaced = new Map<string, Message>();
  // Cheap exit for ordinary boards: even the worst-case bytes fit.
  if (worst <= budget) return replaced;
  const weight = (m: Message) => (openIds.has(m.id) ? 2 : 1);
  const bytes = new Map<string, number>();
  const costAt = (m: Message, cap: number) => {
    if (m.text.length > cap) return jsonBytes(cutText(m.text, cap));
    let known = bytes.get(m.id);
    if (known === undefined) {
      known = jsonBytes(m.text);
      bytes.set(m.id, known);
    }
    return known;
  };
  let chosen = WINDOW_CUTS[WINDOW_CUTS.length - 1] as readonly [number, number];
  for (const level of WINDOW_CUTS) {
    let total = 0;
    for (const m of messages) {
      total +=
        weight(m) * costAt(m, actionable.has(m.id) ? level[1] : level[0]);
      if (total > budget) break;
    }
    if (total <= budget) {
      chosen = level;
      break;
    }
  }
  for (const m of messages) {
    const cap = actionable.has(m.id) ? chosen[1] : chosen[0];
    if (m.text.length > cap)
      replaced.set(m.id, {
        ...m,
        text: cutText(m.text, cap),
        textTruncated: true,
      });
  }
  return replaced;
}

/**
 * Chooses what the snapshot carries: the newest MESSAGE_WINDOW_NEWEST messages,
 * every open question/request (newest MESSAGE_OPEN_CAP), the whole thread
 * (up to MESSAGE_THREAD_CAP) of each included open one, and the messages that
 * reference a current assignment (`assignments` are the ids of assignments not
 * yet accepted). Threads and assignment messages share MESSAGE_EXTRA_CAP so
 * the result is bounded whatever the board holds. The result keeps board order.
 * `all` must be in board order; `unanswered` is the board's own list. The text
 * of what is carried is kept within WINDOW_TEXT_BUDGET (see `fitText`).
 */
export function boundMessages(
  all: readonly Message[],
  unanswered: readonly Message[],
  assignments: readonly string[] = [],
  textBudget = WINDOW_TEXT_BUDGET,
): MessageWindow {
  const selected = new Set<string>();
  const actionable = new Set<string>();
  for (const message of all.slice(-MESSAGE_WINDOW_NEWEST))
    selected.add(message.id);
  const open = unanswered.slice(-MESSAGE_OPEN_CAP);
  for (const message of open) {
    selected.add(message.id);
    actionable.add(message.id);
  }
  const base = selected.size;
  const index = indexThreads(all);
  const room = () => selected.size - base < MESSAGE_EXTRA_CAP;
  for (let i = open.length - 1; i >= 0 && room(); i--) {
    const message = open[i] as Message;
    const { members } = collectThread(
      index,
      rootOf(index, message),
      MESSAGE_THREAD_CAP,
    );
    for (const member of members) {
      if (!room()) break;
      selected.add(member.id);
    }
  }
  if (assignments.length && room()) {
    const wanted = new Set(assignments);
    const taken = new Map<string, number>();
    for (let i = all.length - 1; i >= 0 && room(); i--) {
      const message = all[i] as Message;
      const id = message.assignmentId;
      if (!id || !wanted.has(id)) continue;
      const n = taken.get(id) ?? 0;
      if (n >= MESSAGE_ASSIGNMENT_CAP) continue;
      taken.set(id, n + 1);
      selected.add(message.id);
      actionable.add(message.id);
    }
  }
  const chosen =
    selected.size === all.length
      ? [...all]
      : all.filter((m) => selected.has(m.id));
  const replaced = fitText(
    chosen,
    new Set(open.map((m) => m.id)),
    actionable,
    textBudget,
  );
  const pick = (m: Message) => replaced.get(m.id) ?? m;
  const messages = replaced.size ? chosen.map(pick) : chosen;
  return {
    messages,
    unanswered: open.map(pick),
    messagesTotal: all.length,
    messagesIncluded: messages.length,
    messagesTruncated: messages.length < all.length,
    messagesShortened: messages.filter((m) => m.textTruncated).length,
    messagesCursor:
      messages.length < all.length
        ? encodeCursor(
            all[Math.max(0, all.length - MESSAGE_WINDOW_NEWEST)] as Message,
          )
        : null,
    messageCounts: countMessages(all, unanswered, open.length),
  };
}

/**
 * The messages the relationship graph is built from (at most `limit`, board
 * order): the open questions/requests first so the graph always sees them,
 * then the newest of the graph's kinds.
 */
export function graphMessages(
  all: readonly Message[],
  unanswered: readonly Message[],
  kinds: readonly string[],
  limit = 1000,
): { messages: Message[]; unansweredIds: string[] } {
  const open = unanswered.slice(-Math.floor(limit / 2));
  const chosen = new Set(open.map((m) => m.id));
  for (let i = all.length - 1; i >= 0 && chosen.size < limit; i--) {
    const message = all[i] as Message;
    if (kinds.includes(message.kind)) chosen.add(message.id);
  }
  return {
    messages: all.filter((m) => chosen.has(m.id)),
    unansweredIds: open.map((m) => m.id),
  };
}

const cursorMax = 128;
/** Opaque cursor naming the oldest message a page returned. */
export const encodeCursor = (message: Pick<Message, "at" | "id">) =>
  Buffer.from(`${message.at}|${message.id}`, "utf8").toString("base64url");
/** Strict: only a cursor `encodeCursor` could have produced. */
export function decodeCursor(value: string): { at: string; id: string } | null {
  if (value.length > cursorMax || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  if (Buffer.from(decoded, "utf8").toString("base64url") !== value) return null;
  const at = decoded.slice(0, decoded.indexOf("|"));
  const id = decoded.slice(decoded.indexOf("|") + 1);
  if (
    decoded.indexOf("|") < 1 ||
    at.length > 40 ||
    !Number.isFinite(Date.parse(at)) ||
    !uuid.test(id)
  )
    return null;
  return { at, id };
}

export interface MessagesQuery {
  before: { at: string; id: string } | null;
  limit: number;
  thread: string | null;
  /** One message by id, with its text up to MESSAGE_FULL_MAX characters. */
  id: string | null;
  task: string | null;
  agent: string | null;
  /** Only open questions and requests (no answer by `replyTo`). */
  open: boolean;
}
const queryMax = 600;
/**
 * Strict query parsing: unknown, repeated, malformed, non-canonical or
 * over-long parameters are rejected (null) and never echoed. `thread` and `id`
 * stand alone (`thread` with `limit`). Numbers are canonical decimals.
 */
export function parseMessagesQuery(
  params: URLSearchParams,
  valid: { task: (v: string) => boolean; agent: (v: string) => boolean },
): MessagesQuery | null {
  if (params.toString().length > queryMax) return null;
  const allowed = ["before", "limit", "thread", "id", "task", "agent", "open"];
  for (const key of params.keys()) if (!allowed.includes(key)) return null;
  for (const key of allowed) if (params.getAll(key).length > 1) return null;
  const rawLimit = params.get("limit");
  if (rawLimit !== null && !/^[1-9]\d{0,2}$/.test(rawLimit)) return null;
  const limit = rawLimit === null ? MESSAGES_PAGE_DEFAULT : Number(rawLimit);
  if (limit < 1 || limit > MESSAGES_PAGE_MAX) return null;
  const rawBefore = params.get("before");
  const before = rawBefore === null ? null : decodeCursor(rawBefore);
  if (rawBefore !== null && !before) return null;
  const thread = params.get("thread");
  if (thread !== null && !uuid.test(thread)) return null;
  const id = params.get("id");
  if (id !== null && !uuid.test(id)) return null;
  const task = params.get("task");
  if (task !== null && !valid.task(task)) return null;
  const agent = params.get("agent");
  if (agent !== null && !valid.agent(agent)) return null;
  const rawOpen = params.get("open");
  if (rawOpen !== null && rawOpen !== "1") return null;
  const open = rawOpen === "1";
  if (thread !== null && (before || task !== null || agent !== null || open))
    return null;
  if (thread !== null && id !== null) return null;
  if (
    id !== null &&
    (rawLimit !== null || before || task !== null || agent !== null || open)
  )
    return null;
  return { before, limit, thread, id, task, agent, open };
}

export interface MessagesPage {
  messages: Message[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
}

const openSets = new WeakMap<readonly Message[], Set<string>>();
/**
 * Ids of the open questions and requests of `all`: the board's own rule (a
 * question or request is open until an answer replies to it). Core reads
 * every message file, so an answer the dashboard does not read (a link, an
 * oversized or misnamed file) still counts: `elsewhere` holds the ids such
 * answers reply to. Memoized per list, which the reader shares between
 * requests (`elsewhere` belongs to that list).
 */
export function openIds(
  all: readonly Message[],
  elsewhere: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const known = openSets.get(all);
  if (known) return known;
  const answered = new Set<string>(elsewhere);
  for (const m of all)
    if (m.kind === "answer" && m.replyTo) answered.add(m.replyTo);
  const open = new Set<string>();
  for (const m of all)
    if ((m.kind === "question" || m.kind === "request") && !answered.has(m.id))
      open.add(m.id);
  openSets.set(all, open);
  return open;
}

/**
 * Older messages, newest first. `all` is the board in board order. Work is one
 * binary search plus a backwards scan bounded by the list length.
 */
export function pageMessages(
  all: readonly Message[],
  q: MessagesQuery,
  answeredElsewhere?: ReadonlySet<string>,
): MessagesPage {
  const open = q.open ? openIds(all, answeredElsewhere) : null;
  const matches = (m: Message) =>
    (q.task === null || m.task === q.task) &&
    (q.agent === null || m.from === q.agent || m.to === q.agent) &&
    (open === null || open.has(m.id));
  let end = all.length;
  if (q.before) {
    const cursor = { at: q.before.at, id: q.before.id } as Message;
    let lo = 0;
    let hi = all.length;
    // First position not older than the cursor; everything before it is older.
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareMessages(all[mid] as Message, cursor) < 0) lo = mid + 1;
      else hi = mid;
    }
    end = lo;
  }
  const filtered = q.task !== null || q.agent !== null || open !== null;
  const out: Message[] = [];
  let i = end - 1;
  for (; i >= 0 && out.length < q.limit; i--) {
    const message = all[i] as Message;
    if (matches(message)) out.push(message);
  }
  let hasMore = false;
  for (; i >= 0; i--)
    if (matches(all[i] as Message)) {
      hasMore = true;
      break;
    }
  let total = all.length;
  if (filtered) {
    total = 0;
    for (const message of all) if (matches(message)) total++;
  }
  const last = out[out.length - 1];
  return {
    messages: out,
    nextCursor: hasMore && last ? encodeCursor(last) : null,
    hasMore,
    total,
  };
}

/** `message`, its root and its nearest ancestors, at most `cap` of them. */
function ancestry(index: ThreadIndex, message: Message, cap: number) {
  const chain = [message];
  const seen = new Set([message.id]);
  let current = message;
  while (current.replyTo) {
    const parent = index.byId.get(current.replyTo);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    chain.push(parent);
    current = parent;
  }
  if (chain.length > cap) chain.splice(cap - 1, chain.length - cap);
  return chain;
}

/**
 * The thread containing `id` in board order, at most MESSAGE_THREAD_CAP; null
 * when unknown. `hasMore` says it was cut; a cut thread still holds the
 * message `id`, its root and its nearest ancestors.
 */
export function threadMessages(
  all: readonly Message[],
  id: string,
): MessagesPage | null {
  const index = indexThreads(all);
  const start = index.byId.get(id);
  // An id that only appears as someone's replyTo still names a thread.
  const orphan = start ? null : (index.children.get(id)?.[0] ?? null);
  const anchor = start ?? orphan;
  if (!anchor) return null;
  const root = start ? rootOf(index, start) : anchor;
  const first = start ? root : undefined;
  const collected = first
    ? collectThread(index, first, MESSAGE_THREAD_CAP)
    : collectOrphan(index, id);
  const { truncated } = collected;
  let { members } = collected;
  if (truncated && start) {
    const kept = new Set(ancestry(index, start, MESSAGE_THREAD_CAP));
    for (const m of members) {
      if (kept.size >= MESSAGE_THREAD_CAP) break;
      kept.add(m);
    }
    members = [...kept];
  }
  members.sort(compareMessages);
  return {
    messages: members,
    nextCursor: null,
    hasMore: truncated,
    total: members.length,
  };
}
function collectOrphan(index: ThreadIndex, id: string) {
  const members: Message[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const child of index.children.get(id) ?? []) {
    const part = collectThread(index, child, MESSAGE_THREAD_CAP);
    for (const m of part.members) {
      if (seen.has(m.id)) continue;
      if (members.length >= MESSAGE_THREAD_CAP) {
        truncated = true;
        break;
      }
      seen.add(m.id);
      members.push(m);
    }
    truncated ||= part.truncated;
  }
  return { members, truncated };
}
