// Pure helpers for the bounded message list. The snapshot carries only the
// newest messages plus everything still actionable (see docs/CONTRACTS.md);
// older history is paged in through GET /api/messages. Every count shown on
// a page comes from the snapshot's exact aggregates, never from the length of
// the bounded list.

/** Most older messages kept in the page (paged in plus ones slid out of the window). */
export const OLDER_HISTORY_CAP = 2000;
/** Messages asked for per page. */
export const OLDER_PAGE = 100;
/** Threads fetched by deep link and kept. */
export const THREAD_CACHE = 8;
const uuid = /^[a-f0-9-]{36}$/;

export const validThreadId = (id) => typeof id === "string" && uuid.test(id);

/** The board order: oldest first, the same comparison the server uses. */
export const compareMessages = (a, b) =>
  a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

const isMessage = (m) =>
  m &&
  typeof m === "object" &&
  typeof m.id === "string" &&
  typeof m.at === "string" &&
  typeof m.text === "string";

/** Exact number of open questions and requests on the whole board. */
export function openCount(data) {
  const exact = data?.messageCounts?.unanswered;
  return Number.isSafeInteger(exact) ? exact : (data?.unanswered?.length ?? 0);
}
/** Exact number of messages on the whole board. */
export function totalCount(data) {
  return Number.isSafeInteger(data?.messagesTotal)
    ? data.messagesTotal
    : (data?.messages?.length ?? 0);
}
/** Exact number of messages for a task (every one, loaded or not). */
export function taskCount(data, task, fallback) {
  const exact = data?.messageCounts?.byTask?.[task];
  if (Number.isSafeInteger(exact)) return exact;
  // A task missing from a truncated table has none counted; without the table
  // the loaded list is all there is.
  return data?.messageCounts?.byTask && !data.messageCounts.byTaskTruncated
    ? 0
    : fallback;
}

/** Messages merged by id (the first list wins), in board order. */
export function mergeMessages(...lists) {
  const byId = new Map();
  for (const list of lists)
    for (const message of list ?? [])
      if (isMessage(message) && !byId.has(message.id))
        byId.set(message.id, message);
  return [...byId.values()].sort(compareMessages);
}

export function createOlder() {
  return {
    messages: [],
    /** Where the next page starts; null until the first page was asked for. */
    cursor: null,
    started: false,
    done: false,
    loading: false,
    error: null,
    notice: "",
  };
}
/** True while another page may be asked for. */
export function canLoadOlder(data, older) {
  if (older.done || older.messages.length >= OLDER_HISTORY_CAP) return false;
  if (!data?.messagesTruncated) return false;
  return older.started ? Boolean(older.cursor) : Boolean(data.messagesCursor);
}
export const capReached = (older) => older.messages.length >= OLDER_HISTORY_CAP;

/** Where a page request starts and the path to ask. */
export function olderPath(data, older) {
  const cursor = older.started ? older.cursor : data?.messagesCursor;
  if (!cursor || typeof cursor !== "string") return null;
  return `/api/messages?limit=${OLDER_PAGE}&before=${encodeURIComponent(cursor)}`;
}
/** Appends a validated page; never grows beyond the cap. Returns how many were added. */
export function appendOlder(older, page, loaded) {
  const known = new Set(loaded.map((m) => m.id));
  const fresh = [];
  for (const message of Array.isArray(page?.messages) ? page.messages : [])
    if (isMessage(message) && !known.has(message.id)) fresh.push(message);
  const room = Math.max(0, OLDER_HISTORY_CAP - older.messages.length);
  older.messages = older.messages.concat(fresh.slice(0, room));
  older.started = true;
  older.cursor =
    typeof page?.nextCursor === "string" && page.hasMore === true
      ? page.nextCursor
      : null;
  older.done = older.cursor === null;
  return Math.min(room, fresh.length);
}
/**
 * Messages the next snapshot's window no longer carries but that are newer
 * than what was paged in: kept so there is never a gap between the window and
 * the history loaded below it. Nothing to keep until a page was loaded.
 */
export function slidOut(older, previous, next) {
  if (!older.started || !previous?.messages) return [];
  const still = new Set((next?.messages ?? []).map((m) => m.id));
  const kept = new Set(older.messages.map((m) => m.id));
  return previous.messages.filter((m) => !still.has(m.id) && !kept.has(m.id));
}
export function retainSlidOut(older, previous, next) {
  const gone = slidOut(older, previous, next);
  if (!gone.length) return;
  older.messages = mergeMessages(older.messages, gone).slice(
    -OLDER_HISTORY_CAP,
  );
}

/** The honest line above the list. */
export function windowNote(data, loadedCount) {
  const total = totalCount(data);
  if (!data?.messagesTruncated && loadedCount >= total) return "";
  return `Showing the newest ${loadedCount} of ${total} messages (older ones are not loaded). Open questions and their threads are always included.`;
}
/** Open questions the snapshot could not list individually. */
export function unlistedOpen(data) {
  return Math.max(0, openCount(data) - (data?.unanswered?.length ?? 0));
}
