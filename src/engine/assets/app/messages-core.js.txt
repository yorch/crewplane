// Pure helpers for the bounded message list. The snapshot carries only the
// newest messages plus everything still actionable (see docs/CONTRACTS.md);
// older history is paged in through GET /api/messages. Every count shown on
// a page comes from the snapshot's exact aggregates, never from the length of
// the bounded list.

/** Most older messages kept in the page (paged in plus ones slid out of the window). */
export const OLDER_HISTORY_CAP = 2000;
/** Messages asked for per page. */
export const OLDER_PAGE = 100;
/** The server's window of newest messages (MESSAGE_WINDOW_NEWEST). */
export const WINDOW_NEWEST = 500;
/** Timestamps further ahead than this are treated as clock skew, never as news. */
export const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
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
/** What the server says about an open review request that is no normal wait. */
export function reviewState(data, id) {
  const known = data?.reviewRequests;
  return known && Object.hasOwn(known, id) ? known[id] : null;
}
/** Open on the board, but nobody is going to answer it and nobody needs to. */
export const settledRequest = (data, id) =>
  ["taken-over", "replaced"].includes(reviewState(data, id)?.state);
/** Open questions and requests that still need an answer. */
export function waitingCount(data) {
  const settled = Object.keys(data?.reviewRequests ?? {}).filter((id) =>
    settledRequest(data, id),
  ).length;
  return Math.max(0, openCount(data) - settled);
}
const short = (commit) => String(commit).slice(0, 8);
/** Why an open review request is no normal wait, in words, or null. */
export function reviewNote(data, id) {
  const review = reviewState(data, id);
  switch (review?.state) {
    case "taken-over":
      return "You took over these findings. Nobody will answer this request, so it stays unanswered on the board.";
    case "replaced":
      return `Replaced: a later request asks ${review.reviewer} to review ${short(review.submitted)}, the commit that was submitted.`;
    case "wrong-commit":
      return `Will not start: pinned to ${short(review.pinned)}, but ${review.task} was submitted at ${short(review.submitted)}.`;
    case "no-submission":
      return `Will not start yet: ${review.task} has no submission. It starts only if ${review.task} is submitted at ${short(review.pinned)}.`;
    default:
      return null;
  }
}
/** Exact number of messages on the whole board. */
export function totalCount(data) {
  return Number.isSafeInteger(data?.messagesTotal)
    ? data.messagesTotal
    : (data?.messages?.length ?? 0);
}
/**
 * Messages for a task: `{ count, exact }`. Exact from the aggregates; when the
 * per-task table was cut and the task is not in it, only the loaded list is
 * known, so the number is a lower bound (`exact: false`).
 */
export function taskCount(data, task, fallback) {
  const table = data?.messageCounts?.byTask;
  const exact = table?.[task];
  if (Number.isSafeInteger(exact)) return { count: exact, exact: true };
  // A task missing from a complete table has none counted.
  if (table && !data.messageCounts.byTaskTruncated)
    return { count: 0, exact: true };
  return { count: fallback, exact: false };
}
/** `taskCount` as the label shown on the page: "12" or "at least 12". */
export function taskCountLabel(data, task, fallback) {
  const { count, exact } = taskCount(data, task, fallback);
  return exact ? String(count) : `at least ${count}`;
}
/**
 * Open questions and requests of a task: how many are open, how many of them
 * the snapshot lists, and whether the count is known. `count` is null when the
 * per-task table was cut and the task is not in it (only a lower bound, the
 * listed ones, is known).
 */
export function taskOpen(data, task) {
  const listed = (data?.unanswered ?? []).filter((m) => m.task === task);
  const table = data?.messageCounts?.openByTask;
  const exact = table?.[task];
  let count = null;
  if (Number.isSafeInteger(exact)) count = exact;
  else if (table && !data.messageCounts.openByTaskTruncated) count = 0;
  else if (!table && unlistedOpen(data) === 0) count = listed.length;
  const missing = count === null ? 0 : Math.max(0, count - listed.length);
  return { listed, count, missing, unknown: count === null };
}

/** The paging cursor naming `message` (ASCII only: a time and a UUID), as the server builds it. */
export function encodeCursor(message) {
  return btoa(`${message.at}|${message.id}`)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
/** The oldest of `list` in board order, or null. */
export function oldestOf(list) {
  let oldest = null;
  for (const m of list ?? [])
    if (isMessage(m) && (!oldest || compareMessages(m, oldest) < 0)) oldest = m;
  return oldest;
}
/** Ids that some loaded answer replies to: those questions are no longer open. */
export function answeredIds(...lists) {
  const answered = new Set();
  for (const list of lists)
    for (const m of list ?? [])
      if (m?.kind === "answer" && typeof m.replyTo === "string")
        answered.add(m.replyTo);
  return answered;
}
/** `/api/messages` path for open questions (of `task` when given) older than `before`. */
export function openPath({ task, before } = {}) {
  return `/api/messages?open=1&limit=${OLDER_PAGE}${task ? `&task=${encodeURIComponent(task)}` : ""}${before ? `&before=${encodeURIComponent(before)}` : ""}`;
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
    /** How many of `messages` were paged in (the rest slid out of the window); only these count towards the cap. */
    paged: 0,
    /** Where the next page starts; null until the first page was asked for. */
    cursor: null,
    started: false,
    done: false,
    loading: false,
    /** Bumped when the loaded history is cleared, so a page still in flight is dropped. */
    generation: 0,
    error: null,
    notice: "",
  };
}
/** True while another page may be asked for. */
export function canLoadOlder(data, older) {
  if (older.done || older.paged >= OLDER_HISTORY_CAP) return false;
  if (!data?.messagesTruncated) return false;
  return older.started ? Boolean(older.cursor) : Boolean(data.messagesCursor);
}
export const capReached = (older) => older.paged >= OLDER_HISTORY_CAP;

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
  const room = Math.max(0, OLDER_HISTORY_CAP - older.paged);
  older.messages = older.messages.concat(fresh.slice(0, room));
  older.paged += Math.min(room, fresh.length);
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
/** The time and id a paging cursor names, or null for anything else. */
export function cursorParts(cursor) {
  if (typeof cursor !== "string" || cursor.length > 128) return null;
  try {
    const bytes = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const text = new TextDecoder().decode(
      Uint8Array.from(bytes, (ch) => ch.charCodeAt(0)),
    );
    const cut = text.indexOf("|");
    return cut < 1 ? null : { at: text.slice(0, cut), id: text.slice(cut + 1) };
  } catch {
    return null;
  }
}
/**
 * True when messages arrived between two snapshots that neither window
 * carries: the previous window's newest message is older than where the next
 * window starts (more than the window's newest messages arrived at once, for
 * example after a long hidden tab). The history loaded below would then have
 * a hole.
 */
export function windowGap(previous, next, now = Date.now()) {
  const start = cursorParts(next?.messagesCursor);
  if (!start || !previous?.messages?.length) return false;
  // The count is exact: 500 or more new messages cannot all be in a window of
  // 500, whatever their timestamps say.
  if (
    Number.isSafeInteger(previous.messagesTotal) &&
    Number.isSafeInteger(next?.messagesTotal) &&
    next.messagesTotal - previous.messagesTotal >= WINDOW_NEWEST
  )
    return true;
  // A message stamped in the future (clock skew, or a hostile record) must not
  // make the previous window look newer than it is: ignore those stamps.
  const limit = now + FUTURE_TOLERANCE_MS;
  let newest = null;
  for (const m of previous.messages) {
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || at > limit) continue;
    if (!newest || compareMessages(m, newest) > 0) newest = m;
  }
  return newest ? compareMessages(newest, start) < 0 : false;
}
export const GAP_NOTICE =
  "Many messages arrived since you last looked, so the older messages you had loaded were cleared to avoid a gap. Load older messages again to continue.";
export function retainSlidOut(older, previous, next) {
  if (!older.started) return;
  if (windowGap(previous, next)) {
    // Never show history with a hole in it: start again from the new window.
    older.messages = [];
    older.paged = 0;
    older.cursor = null;
    older.started = false;
    older.done = false;
    older.generation += 1;
    older.notice = GAP_NOTICE;
    return;
  }
  const gone = slidOut(older, previous, next);
  if (!gone.length) return;
  // Slid-out messages are bounded too (by what arrives while the page is
  // open), apart from the paged-in ones that count towards the cap.
  older.messages = mergeMessages(older.messages, gone).slice(
    -2 * OLDER_HISTORY_CAP,
  );
}

/**
 * Fetch with a bounded, abortable retry for a busy server: a 503 is retried
 * after its Retry-After (seconds, clamped to 1-10), at most `retries` times
 * (default 2, the second after twice as long). Any other answer, or an
 * error, is returned or thrown at once. `signal` aborts waiting and fetching.
 */
export const RETRY_MAX_SECONDS = 10;
export function retryDelayMs(response, attempt) {
  const raw = Number(response?.headers?.get?.("Retry-After"));
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : 2;
  return (
    Math.min(RETRY_MAX_SECONDS, Math.max(1, seconds)) * 1000 * 2 ** attempt
  );
}
export async function fetchRetry(doFetch, options = {}) {
  const { signal, retries = 2, sleep = defaultSleep } = options;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const response = await doFetch();
    if (response.status !== 503 || attempt >= retries) return response;
    await sleep(retryDelayMs(response, attempt), signal);
  }
}
function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** What the window always carries, with its limits (the server's constants). */
export const WINDOW_LIMITS =
  "Open questions are included up to the newest 1,000, each with its thread up to 200 messages (2,000 thread and assignment messages in all).";
/** The honest line above the list. */
export function windowNote(data, loadedCount) {
  const total = totalCount(data);
  if (!data?.messagesTruncated && loadedCount >= total) return "";
  const shortened = Number.isSafeInteger(data?.messagesShortened)
    ? data.messagesShortened
    : 0;
  return `Showing the newest ${loadedCount} of ${total} messages (older ones are not loaded). ${WINDOW_LIMITS}${shortened ? ` ${shortened} ${shortened === 1 ? "message has" : "messages have"} shortened text; open its thread to read it in full.` : ""}`;
}
/** Open questions the snapshot could not list individually. */
export function unlistedOpen(data) {
  return Math.max(0, openCount(data) - (data?.unanswered?.length ?? 0));
}

/**
 * Pager for the open questions beyond the snapshot's newest 1,000 (the Open
 * tab, which also covers questions with no task). It walks backwards from the
 * oldest listed open question through `GET /api/messages?open=1`.
 */
export function createOpenPager() {
  return {
    /**
     * Ids some answer replied to, remembered as soon as the answer was seen in
     * any snapshot (oldest forgotten past ANSWERED_MEMORY): once the answer
     * slides out of the window its question must not become open again.
     */
    answered: new Set(),
    messages: [],
    paged: 0,
    cursor: null,
    started: false,
    done: false,
    loading: false,
    generation: 0,
    error: null,
  };
}
/** Most answered ids remembered (each is one 36-character id). */
export const ANSWERED_MEMORY = 20000;
/** Adds the answers of `lists` to the pager's memory (bounded, oldest forgotten). */
export function rememberAnswered(pager, ...lists) {
  for (const id of answeredIds(...lists)) {
    pager.answered.delete(id);
    pager.answered.add(id);
  }
  while (pager.answered.size > ANSWERED_MEMORY)
    pager.answered.delete(pager.answered.values().next().value);
}
/** Ids answered in the current window or remembered by the pager: not open any more. */
export function answeredNow(data, pager) {
  const answered = answeredIds(data?.messages);
  for (const id of pager?.answered ?? []) answered.add(id);
  return answered;
}
/** Paged-in open questions still open and not already listed. */
export function pagedOpen(data, pager) {
  const listed = new Set((data?.unanswered ?? []).map((m) => m.id));
  const answered = answeredNow(data, pager);
  return pager.messages.filter((m) => !listed.has(m.id) && !answered.has(m.id));
}
/** Open questions counted on the board that neither the snapshot nor the pager lists. */
export function unreachedOpen(data, pager) {
  return Math.max(
    0,
    openCount(data) -
      (data?.unanswered?.length ?? 0) -
      pagedOpen(data, pager).length,
  );
}
export function canLoadOpen(data, pager) {
  if (pager.done || pager.paged >= OLDER_HISTORY_CAP) return false;
  if (pager.started) return Boolean(pager.cursor);
  return unlistedOpen(data) > 0 && Boolean(oldestOf(data?.unanswered));
}
/** Where the next open page starts: the oldest listed question first, then the server's cursor. */
export function openPagerPath(data, pager) {
  if (pager.started) {
    return pager.cursor ? openPath({ before: pager.cursor }) : null;
  }
  const oldest = oldestOf(data?.unanswered);
  return oldest ? openPath({ before: encodeCursor(oldest) }) : openPath();
}
/** Appends a validated page of open questions; returns how many were added. */
export function appendOpen(pager, page, known) {
  const seen = new Set(known.map((m) => m.id));
  const fresh = [];
  for (const message of Array.isArray(page?.messages) ? page.messages : [])
    if (isMessage(message) && !seen.has(message.id)) fresh.push(message);
  const room = Math.max(0, OLDER_HISTORY_CAP - pager.paged);
  const taken = fresh.filter((m) => !pager.answered.has(m.id)).slice(0, room);
  pager.messages = mergeMessages(pager.messages, taken);
  pager.paged += taken.length;
  pager.started = true;
  pager.cursor =
    typeof page?.nextCursor === "string" && page.hasMore === true
      ? page.nextCursor
      : null;
  pager.done = pager.cursor === null;
  return taken.length;
}
/**
 * Keeps the open pager gap-free as the snapshot slides: a question that left
 * the newest-1,000 list without an answer is kept in the pager, and a window
 * gap (too many messages arrived at once to tell what was answered) starts it
 * again.
 */
export function retainOpen(pager, previous, next) {
  // Remember every answer seen, started or not: a question answered while the
  // answer is in the window must stay answered after the answer slides out.
  rememberAnswered(pager, previous?.messages, next?.messages);
  if (!pager.started) return;
  const restart = () => {
    pager.messages = [];
    pager.paged = 0;
    pager.cursor = null;
    pager.started = false;
    pager.done = false;
    pager.generation += 1;
  };
  if (windowGap(previous, next)) return restart();
  const still = new Set((next?.unanswered ?? []).map((m) => m.id));
  const answered = answeredNow(next, pager);
  const kept = new Set(pager.messages.map((m) => m.id));
  const gone = (previous?.unanswered ?? []).filter(
    (m) => !still.has(m.id) && !answered.has(m.id) && !kept.has(m.id),
  );
  // Questions answered since they were paged in leave the pager for good.
  pager.messages = pager.messages.filter((m) => !answered.has(m.id));
  if (gone.length)
    pager.messages = mergeMessages(pager.messages, gone).slice(
      -2 * OLDER_HISTORY_CAP,
    );
  pager.paged = Math.min(pager.paged, pager.messages.length);
  // The board's exact count is the check on all of this: more questions
  // listed and paged than are open means one was answered where this page
  // could not see it, so start again rather than show a closed question.
  if (
    Number.isSafeInteger(next?.messageCounts?.unanswered) &&
    (next?.unanswered?.length ?? 0) + pagedOpen(next, pager).length >
      openCount(next)
  )
    restart();
}

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const noun = (n, one, many) => (n === 1 ? one : many);
/** Open questions and requests the supervisor counts but this dashboard does not read. */
export const unreadableOpen = (data) => count(data?.messagesUnreadableOpen);
/** The Overview row's wording (fixed phrase and a count; never message text). */
export function unreadableOpenText(data) {
  const n = unreadableOpen(data);
  return `${n} open ${noun(n, "question or request exists", "questions or requests exist")} that this dashboard will not read (symlinked, oversized, misnamed or malformed files). The supervisor still acts on ${noun(n, "it", "them")}; inspect the board store.`;
}
/**
 * One accurate line for each kind of record the dashboard leaves out:
 * malformed ones (no usable id or time) and unreadable ones (a symlink, not a
 * regular file, over 1 MiB, or a name that is not its id), each said as what
 * it is, and what the supervisor does about open ones.
 */
export function unreadableNotes(data) {
  const lines = [];
  const invalid = count(data?.messagesInvalid);
  const unreadable = count(data?.messagesUnreadable);
  const open = unreadableOpen(data);
  if (invalid)
    lines.push(
      `${invalid} ${noun(invalid, "record", "records")} in the message store ${noun(invalid, "is not a valid message", "are not valid messages")} (no usable id or time) and ${noun(invalid, "is", "are")} not shown or counted.`,
    );
  if (unreadable)
    lines.push(
      `${unreadable} message ${noun(unreadable, "file", "files")} in the store ${noun(unreadable, "is", "are")} not read by this dashboard (a symbolic link, not a regular file, over 1 MiB, or not named after its id) and ${noun(unreadable, "is", "are")} not shown or counted.`,
    );
  if (open)
    lines.push(
      `${open} of the records left out ${noun(open, "is an open question or request", "are open questions or requests")} that the supervisor still acts on; inspect the board store.`,
    );
  return lines;
}
