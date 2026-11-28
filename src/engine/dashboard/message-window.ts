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
/** Longest message body carried; longer text is cut (the board file is untouched). */
export const MESSAGE_TEXT_MAX = 20000;
/** Most distinct kinds / tasks reported in the aggregates. */
export const MESSAGE_COUNT_KEYS = 64;
export const MESSAGE_TASK_COUNT_KEYS = 2000;
/** Messages per `/api/messages` page. */
export const MESSAGES_PAGE_DEFAULT = 50;
export const MESSAGES_PAGE_MAX = 100;

const uuid = /^[a-f0-9-]{36}$/;
export const messageIdPattern = uuid;

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" ? value.slice(0, max) : null;

/**
 * The one projection used by the snapshot and `/api/messages`: only the known
 * string fields, bounded; anything else in the stored file is dropped. Returns
 * null for a record that is not a message.
 */
export function projectMessage(raw: unknown): Message | null {
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const id = text(m.id, 64);
  const at = text(m.at, 40);
  if (!id || at === null) return null;
  const out: Message = {
    id,
    at,
    from: text(m.from, 64) ?? "",
    to: text(m.to, 64) ?? "",
    kind: text(m.kind, 32) ?? "",
    task: text(m.task, 128),
    replyTo: text(m.replyTo, 64),
    text: text(m.text, MESSAGE_TEXT_MAX) ?? "",
  };
  const review = text(m.reviewCommit, 64);
  if (review) out.reviewCommit = review;
  const assignment = text(m.assignmentId, 64);
  if (assignment) out.assignmentId = assignment;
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
}
export interface MessageWindow {
  messages: Message[];
  /** The unanswered messages carried (newest MESSAGE_OPEN_CAP). */
  unanswered: Message[];
  messagesTotal: number;
  messagesIncluded: number;
  messagesTruncated: boolean;
  /** Where older paging starts: the oldest of the newest window; null when nothing is cut. */
  messagesCursor: string | null;
  messageCounts: MessageCounts;
}

/** Aggregates over the whole board: computed before any bounding. */
export function countMessages(
  all: readonly Message[],
  unanswered: readonly Message[],
  included = unanswered.length,
): MessageCounts {
  const byKind = new Map<string, number>();
  const byTask = new Map<string, number>();
  for (const message of all) {
    byKind.set(message.kind, (byKind.get(message.kind) ?? 0) + 1);
    if (message.task)
      byTask.set(message.task, (byTask.get(message.task) ?? 0) + 1);
  }
  const kinds: Record<string, number> = Object.create(null);
  let other = 0;
  for (const [kind, n] of [...byKind].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )) {
    if (Object.keys(kinds).length < MESSAGE_COUNT_KEYS) kinds[kind] = n;
    else other += n;
  }
  if (other) kinds.other = (kinds.other ?? 0) + other;
  const taskEntries = [...byTask].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const tasks: Record<string, number> = Object.create(null);
  for (const [task, n] of taskEntries.slice(0, MESSAGE_TASK_COUNT_KEYS))
    tasks[task] = n;
  return {
    total: all.length,
    unanswered: unanswered.length,
    openQuestions: unanswered.filter((m) => m.kind === "question").length,
    openRequests: unanswered.filter((m) => m.kind === "request").length,
    unansweredIncluded: Math.min(included, unanswered.length),
    byKind: { ...kinds },
    byTask: { ...tasks },
    byTaskTruncated: taskEntries.length > MESSAGE_TASK_COUNT_KEYS,
  };
}

/**
 * Chooses what the snapshot carries: the newest MESSAGE_WINDOW_NEWEST messages,
 * every open question/request (newest MESSAGE_OPEN_CAP), the whole thread
 * (up to MESSAGE_THREAD_CAP) of each included open one, and the messages that
 * reference a current assignment (`assignments` are the ids of assignments not
 * yet accepted). Threads and assignment messages share MESSAGE_EXTRA_CAP so
 * the result is bounded whatever the board holds. The result keeps board order.
 * `all` must be in board order; `unanswered` is the board's own list.
 */
export function boundMessages(
  all: readonly Message[],
  unanswered: readonly Message[],
  assignments: readonly string[] = [],
): MessageWindow {
  const selected = new Set<string>();
  for (const message of all.slice(-MESSAGE_WINDOW_NEWEST))
    selected.add(message.id);
  const open = unanswered.slice(-MESSAGE_OPEN_CAP);
  for (const message of open) selected.add(message.id);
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
    }
  }
  const messages =
    selected.size === all.length
      ? [...all]
      : all.filter((m) => selected.has(m.id));
  return {
    messages,
    unanswered: [...open],
    messagesTotal: all.length,
    messagesIncluded: messages.length,
    messagesTruncated: messages.length < all.length,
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
  task: string | null;
  agent: string | null;
}
const queryMax = 600;
/**
 * Strict query parsing: unknown, repeated, malformed or over-long parameters
 * are rejected (null) and never echoed. `thread` stands alone (with `limit`).
 */
export function parseMessagesQuery(
  params: URLSearchParams,
  valid: { task: (v: string) => boolean; agent: (v: string) => boolean },
): MessagesQuery | null {
  if (params.toString().length > queryMax) return null;
  const allowed = ["before", "limit", "thread", "task", "agent"];
  for (const key of params.keys()) if (!allowed.includes(key)) return null;
  for (const key of allowed) if (params.getAll(key).length > 1) return null;
  const rawLimit = params.get("limit");
  if (rawLimit !== null && !/^\d{1,3}$/.test(rawLimit)) return null;
  const limit = rawLimit === null ? MESSAGES_PAGE_DEFAULT : Number(rawLimit);
  if (limit < 1 || limit > MESSAGES_PAGE_MAX) return null;
  const rawBefore = params.get("before");
  const before = rawBefore === null ? null : decodeCursor(rawBefore);
  if (rawBefore !== null && !before) return null;
  const thread = params.get("thread");
  if (thread !== null && !uuid.test(thread)) return null;
  const task = params.get("task");
  if (task !== null && !valid.task(task)) return null;
  const agent = params.get("agent");
  if (agent !== null && !valid.agent(agent)) return null;
  if (thread !== null && (before || task !== null || agent !== null))
    return null;
  return { before, limit, thread, task, agent };
}

export interface MessagesPage {
  messages: Message[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
}
const matches = (m: Message, q: MessagesQuery) =>
  (q.task === null || m.task === q.task) &&
  (q.agent === null || m.from === q.agent || m.to === q.agent);

/**
 * Older messages, newest first. `all` is the board in board order. Work is one
 * binary search plus a backwards scan bounded by the list length.
 */
export function pageMessages(
  all: readonly Message[],
  q: MessagesQuery,
): MessagesPage {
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
  const filtered = q.task !== null || q.agent !== null;
  const out: Message[] = [];
  let i = end - 1;
  for (; i >= 0 && out.length < q.limit; i--) {
    const message = all[i] as Message;
    if (matches(message, q)) out.push(message);
  }
  let hasMore = false;
  for (; i >= 0; i--)
    if (matches(all[i] as Message, q)) {
      hasMore = true;
      break;
    }
  let total = all.length;
  if (filtered) {
    total = 0;
    for (const message of all) if (matches(message, q)) total++;
  }
  const last = out[out.length - 1];
  return {
    messages: out,
    nextCursor: hasMore && last ? encodeCursor(last) : null,
    hasMore,
    total,
  };
}

/** The whole thread containing `id` in board order (at most MESSAGE_THREAD_CAP); null when unknown. */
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
  const { members, truncated } = first
    ? collectThread(index, first, MESSAGE_THREAD_CAP)
    : collectOrphan(index, id);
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
