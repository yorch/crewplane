import { answerCommand, resendReviewCommand } from "./answer-core.js";
import { badge } from "./badges.js";
import { decisionBlock } from "./controls.js";
import {
  closeLink,
  detailHeading,
  el,
  emptyState,
  firstLine,
  includesText,
  link,
} from "./dom.js";
import { clearButton, hasClearable, syncClear } from "./filters.js";
import { agentLink, taskLink, taskTitle } from "./links.js";
import {
  aborted,
  abortMessageRequests,
  requestMessages,
} from "./message-fetch.js";
import {
  appendOlder,
  appendOpen,
  canLoadOlder,
  canLoadOpen,
  capReached,
  mergeMessages,
  OLDER_HISTORY_CAP,
  olderPath,
  openCount,
  openPagerPath,
  pagedOpen,
  reviewNote,
  reviewState,
  settledRequest,
  THREAD_CACHE,
  totalCount,
  unreachedOpen,
  unreadableNotes,
  validThreadId,
  windowNote,
} from "./messages-core.js";
import { hrefFor } from "./route.js";
import { $, hooks, store } from "./store.js";
import { timeEl } from "./time.js";
import { commandLine } from "./view-parts.js";

// The messages this page can show: the snapshot's bounded window plus whatever
// was paged in. Search, filters and thread lookups work on these only; the
// command palette and alerts read the snapshot alone, so nothing paged in here
// is ever indexed or announced.
const loadedMessages = () =>
  mergeMessages(store.data.messages, store.older.messages);
const fetchedThreadMessages = () =>
  [...store.threads.values()].flatMap((t) =>
    t.state === "ok" ? t.messages : [],
  );

/** Ids of the open questions this page knows: the snapshot's list and the ones paged in. */
const openIdSet = () =>
  new Set(
    [...store.data.unanswered, ...pagedOpen(store.data, store.openOlder)].map(
      (message) => message.id,
    ),
  );

/** What the list says about an open review request that is no normal wait. */
const REVIEW_LABELS = {
  "taken-over": "Findings taken over",
  replaced: "Replaced",
  "wrong-commit": "Will not start: wrong commit",
  "no-submission": "Will not start yet: no submission",
};
const FULL_TEXT_CACHE = 16;
const FAILED_OLDER = "Could not load older messages. Try again.";
async function loadOlder() {
  const older = store.older;
  if (older.loading) return;
  const path = olderPath(store.data, older);
  if (!path) return;
  const generation = older.generation;
  older.loading = true;
  older.error = null;
  hooks.render();
  try {
    const { ok, body } = await requestMessages(path);
    if (!ok) throw new Error("page");
    // A snapshot that cleared the history meanwhile makes this page stale.
    if (generation !== older.generation) return;
    const added = appendOlder(older, body, loadedMessages());
    // The new rows are older: show them without another click.
    store.messageLimit += added;
    older.notice =
      added === 1
        ? "Loaded 1 older message."
        : `Loaded ${added} older messages.`;
  } catch (error) {
    if (!aborted(error)) older.error = FAILED_OLDER;
  } finally {
    older.loading = false;
    hooks.render();
  }
}
const FAILED_OPEN = "Could not load older open questions. Try again.";
async function loadOpen() {
  const pager = store.openOlder;
  if (pager.loading) return;
  const path = openPagerPath(store.data, pager);
  if (!path) return;
  const generation = pager.generation;
  pager.loading = true;
  pager.error = null;
  hooks.render();
  try {
    const { ok, body } = await requestMessages(path);
    if (!ok) throw new Error("page");
    if (generation !== pager.generation) return;
    appendOpen(pager, body, store.data.unanswered);
  } catch (error) {
    if (!aborted(error)) pager.error = FAILED_OPEN;
  } finally {
    pager.loading = false;
    hooks.render();
  }
}
const THREAD_CUT =
  "This thread is truncated: it has more messages than the dashboard loads at once, so some are missing here.";
const THREAD_FAILED = "Could not load this thread. Try again.";
async function fetchThread(id) {
  if (store.threads.get(id)?.state === "loading") return;
  store.threads.set(id, { state: "loading", messages: [] });
  while (store.threads.size > THREAD_CACHE)
    store.threads.delete(store.threads.keys().next().value);
  let next;
  try {
    const { ok, status, body } = await requestMessages(
      `/api/messages?thread=${encodeURIComponent(id)}`,
    );
    if (status === 404 || status === 400)
      next = { state: "missing", messages: [] };
    else if (!ok) throw new Error(String(status));
    else
      next = {
        state: "ok",
        messages: mergeMessages(
          Array.isArray(body?.messages) ? body.messages : [],
        ),
        hasMore: body?.hasMore === true,
      };
  } catch (error) {
    if (aborted(error)) {
      store.threads.delete(id);
      return;
    }
    next = { state: "error", messages: [] };
  }
  if (store.threads.has(id)) store.threads.set(id, next);
  hooks.render();
}
/** Reads one shortened message whole (up to the board's 32,768 characters). */
async function fetchFullText(id) {
  if (store.fullText.get(id)?.state === "loading") return;
  store.fullText.set(id, { state: "loading", text: "", truncated: false });
  while (store.fullText.size > FULL_TEXT_CACHE)
    store.fullText.delete(store.fullText.keys().next().value);
  let next;
  try {
    const { ok, status, body } = await requestMessages(
      `/api/messages?id=${encodeURIComponent(id)}`,
    );
    const found = body?.messages?.[0];
    next =
      ok && found?.id === id && typeof found.text === "string"
        ? {
            state: "ok",
            text: found.text,
            truncated: found.textTruncated === true,
          }
        : // 404: the message is not readable (gone, or a file the dashboard
          // does not read). Trying again cannot help, so it is not offered.
          status === 404
          ? { state: "unavailable", text: "", truncated: false }
          : { state: "error", text: "", truncated: false };
  } catch (error) {
    if (aborted(error)) {
      store.fullText.delete(id);
      return;
    }
    next = { state: "error", text: "", truncated: false };
  }
  if (store.fullText.has(id)) store.fullText.set(id, next);
  hooks.render();
}
export function leaveMessages() {
  abortMessageRequests();
  store.older.loading = false;
  store.openOlder.loading = false;
}

function buildThreadIndex(list) {
  const byId = new Map(list.map((message) => [message.id, message]));
  const children = new Map();
  for (const message of list) {
    if (!message.replyTo) continue;
    const siblings = children.get(message.replyTo) ?? [];
    siblings.push(message);
    children.set(message.replyTo, siblings);
  }
  return { byId, children };
}
function threadRootId(index, message) {
  const seen = new Set();
  let current = message;
  while (
    current.replyTo &&
    index.byId.has(current.replyTo) &&
    !seen.has(current.id)
  ) {
    seen.add(current.id);
    current = index.byId.get(current.replyTo);
  }
  return current.id;
}
function resolveThreadRoot(index, id) {
  const message = index.byId.get(id) ?? index.children.get(id)?.[0];
  return message ? threadRootId(index, message) : null;
}
function collectThread(index, rootId) {
  const ordered = [];
  const visited = new Set();
  const stack = [[rootId, 0]];
  while (stack.length) {
    const [id, depth] = stack.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const message = index.byId.get(id);
    if (message) ordered.push({ message, depth });
    for (const child of (index.children.get(id) ?? []).toReversed())
      stack.push([child.id, depth + 1]);
  }
  return ordered;
}
function visibleMessage(message, params) {
  if (
    params.agent &&
    ![message.from, message.to].includes(params.agent) &&
    message.to !== "all"
  )
    return false;
  if (
    params.phase &&
    store.data.tasks.find((task) => task.id === message.task)?.phase !==
      params.phase
  )
    return false;
  return includesText(
    `${message.text} ${message.task ?? ""} ${message.from} ${message.to}`,
    params.q,
  );
}
const kindMark = (kind, waiting) =>
  waiting ? badge(kind, "warning") : el("span", kind, "message-kind");
function messageRow(message, open, index) {
  const row = el("li");
  const selected = store.route.params.thread === message.id;
  const settled = settledRequest(store.data, message.id);
  const waiting = open && !settled;
  const anchor = link(
    hrefFor("messages", { ...store.route.params, thread: message.id }),
    undefined,
    `message-row${waiting ? " is-open" : ""}${selected ? " is-selected" : ""}`,
  );
  anchor.dataset.focusKey = `message:${message.id}`;
  anchor.dataset.messageId = message.id;
  if (selected) anchor.setAttribute("aria-current", "true");
  const route = el("span", undefined, "message-route");
  route.append(
    el(waiting ? "strong" : "span", message.from),
    ` → ${message.to}`,
  );
  const note = (text) => route.append(" ", el("span", text, "message-note"));
  const replies = (index.children.get(message.id) ?? []).length;
  if (replies) note(`${replies} ${replies === 1 ? "reply" : "replies"}`);
  // Under "Open" every row waits; only the other reasons are worth a word.
  const review = open ? reviewState(store.data, message.id) : null;
  if (REVIEW_LABELS[review?.state]) note(REVIEW_LABELS[review.state]);
  else if (open && store.route.params.filter === "all") note("unanswered");
  anchor.append(
    kindMark(message.kind, waiting),
    route,
    timeEl(message.at, true),
    el("span", firstLine(message.text), "message-row-text"),
    el("span", message.task ?? "General", "mono message-task"),
  );
  row.append(anchor);
  return row;
}
function renderNote(loadedCount, filtered) {
  const note = $("messages-note");
  const lines = [];
  const window = windowNote(store.data, loadedCount);
  if (window) lines.push(window);
  const unlisted = unreachedOpen(store.data, store.openOlder);
  if (unlisted)
    lines.push(
      `${unlisted} older open ${unlisted === 1 ? "question is" : "questions are"} counted but not listed (${store.data.unanswered.length + pagedOpen(store.data, store.openOlder).length} are shown).`,
    );
  lines.push(...unreadableNotes(store.data));
  if (filtered && window)
    lines.push(
      "Search and filters apply only to the messages loaded here, not the whole board.",
    );
  note.hidden = !lines.length;
  const text = lines.join(" ");
  if (note.textContent !== text) note.textContent = text;
  // Only the answer to a "Load older" is announced: the counts above change
  // with every message, and a live region would read all of them out each time.
  const notice = [
    store.openOlder.error,
    store.older.error || store.older.notice,
  ]
    .filter(Boolean)
    .join(" ");
  if ($("messages-notice").textContent !== notice)
    $("messages-notice").textContent = notice;
}
/**
 * What a search or filter found. Empty without one, so new messages alone say
 * nothing; rewritten only when the words change, so a poll is silent.
 */
function renderResult(count, { filtered, showOpen }) {
  const noun = showOpen
    ? `open ${count === 1 ? "question" : "questions"}`
    : count === 1
      ? "message"
      : "messages";
  const text =
    filtered && !store.partial
      ? count
        ? `${count} ${noun} found`
        : `No ${noun} found`
      : "";
  if ($("message-result").textContent !== text)
    $("message-result").textContent = text;
}
function renderMessageList(index, list) {
  const params = store.route.params;
  const limitKey = JSON.stringify([params.q, params.agent, params.phase]);
  if (limitKey !== store.messageLimitKey) {
    store.messageLimitKey = limitKey;
    store.messageLimit = 100;
  }
  const showOpen = (params.filter ?? "open") === "open";
  const openIds = openIdSet();
  const questions = mergeMessages(
    store.data.unanswered,
    pagedOpen(store.data, store.openOlder),
  ).filter((m) => visibleMessage(m, params));
  const messages = list.filter((m) => visibleMessage(m, params)).toReversed();
  // Exact board totals unless a filter narrows them to what is loaded.
  const filtered = hasClearable("messages");
  const known = (count) => (store.partial ? "–" : String(count));
  $("question-count").textContent = known(
    filtered ? questions.length : openCount(store.data),
  );
  $("message-count").textContent = known(
    filtered ? messages.length : totalCount(store.data),
  );
  renderNote(list.length, filtered);
  renderResult(showOpen ? questions.length : messages.length, {
    filtered,
    showOpen,
  });
  $("messages-open").setAttribute("aria-pressed", String(showOpen));
  $("messages-all").setAttribute("aria-pressed", String(!showOpen));
  $("questions").hidden = !showOpen;
  $("messages").hidden = showOpen;
  $("message-agent-help").hidden = !params.agent;
  const emptyNode = (title, hint) => {
    if (store.partial)
      return emptyState(
        "Messages are not shown.",
        "The project board cannot be read.",
      );
    const node = emptyState(title, hint);
    if (hasClearable("messages")) node.append(clearButton("messages"));
    return node;
  };
  if (showOpen) {
    const rows = el("ol", undefined, "message-rows");
    rows.append(...questions.map((m) => messageRow(m, true, index)));
    const decisions = decisionBlock("h2");
    const pager = store.openOlder;
    let loadMore = null;
    if (canLoadOpen(store.data, pager)) {
      loadMore = el(
        "button",
        pager.loading
          ? "Loading older open questions…"
          : `Load older open questions (${unreachedOpen(store.data, pager)} not listed)`,
        "more-button",
      );
      loadMore.type = "button";
      loadMore.dataset.focusKey = "open-more";
      loadMore.id = "messages-load-open";
      if (pager.loading) loadMore.setAttribute("aria-disabled", "true");
      loadMore.addEventListener("click", loadOpen);
    }
    $("questions").replaceChildren(
      ...(decisions ? [decisions] : []),
      questions.length
        ? rows
        : emptyNode(
            "No open questions in this view.",
            "Questions and requests appear here until they receive an answer.",
          ),
      ...(loadMore ? [loadMore] : []),
    );
    $("messages").replaceChildren();
  } else {
    const visible = messages.slice(0, store.messageLimit);
    const rows = el("ol", undefined, "message-rows");
    rows.append(...visible.map((m) => messageRow(m, openIds.has(m.id), index)));
    const nodes = [
      messages.length ? rows : emptyNode("No messages in this view."),
    ];
    if (messages.length <= visible.length && capReached(store.older))
      nodes.push(
        el(
          "p",
          `Loaded history is capped at ${OLDER_HISTORY_CAP} older messages to keep this page responsive; ${Math.max(0, totalCount(store.data) - list.length)} older messages are not loaded.`,
          "note",
        ),
      );
    else if (
      messages.length <= visible.length &&
      canLoadOlder(store.data, store.older)
    ) {
      const load = el(
        "button",
        store.older.loading
          ? "Loading older messages…"
          : `Load older messages (${Math.max(0, totalCount(store.data) - list.length)} not loaded)`,
        "more-button",
      );
      load.type = "button";
      load.dataset.focusKey = "messages-more";
      load.id = "messages-load-older";
      if (store.older.loading) load.setAttribute("aria-disabled", "true");
      load.addEventListener("click", loadOlder);
      nodes.push(load);
    }
    if (messages.length > visible.length) {
      const more = el("button", "Show older messages", "more-button");
      more.type = "button";
      more.dataset.focusKey = "messages-more";
      more.addEventListener("click", () => {
        store.messageLimit += 100;
        hooks.render();
      });
      nodes.push(more);
    }
    $("messages").replaceChildren(...nodes);
    $("questions").replaceChildren();
  }
}
function shortenedNote(id, full) {
  const wrap = el("p", undefined, "note");
  wrap.append(
    full?.state === "ok"
      ? "Text shortened — this is as much as the board keeps in one read. "
      : "Text shortened — read it in full from the board. ",
  );
  if (full?.state === "unavailable")
    wrap.append("The full text is not available.");
  else if (full?.state !== "ok") {
    const button = el(
      "button",
      full?.state === "loading"
        ? "Loading…"
        : full?.state === "error"
          ? "Could not load — try again"
          : "Show full text",
      "text-button",
    );
    button.type = "button";
    button.dataset.focusKey = `full-text:${id}`;
    if (full?.state === "loading") button.setAttribute("aria-disabled", "true");
    button.addEventListener("click", () => {
      if (full?.state !== "loading") fetchFullText(id);
    });
    wrap.append(button);
  }
  return wrap;
}
function renderThreadDetail(index) {
  const pane = $("thread-detail");
  const split = $("messages-split");
  const id = store.route.params.thread;
  split.classList.toggle("has-detail", Boolean(id));
  if (!id) {
    pane.removeAttribute("aria-labelledby");
    pane.replaceChildren(
      emptyState(
        "No message selected",
        "The whole thread opens here, with the command to answer it if it is still open.",
      ),
    );
    return;
  }
  const closeHref = hrefFor("messages", {
    ...store.route.params,
    thread: undefined,
  });
  const close = closeLink(closeHref, "Close thread");
  const rootId = resolveThreadRoot(index, id);
  pane.setAttribute("aria-labelledby", "thread-detail-title");
  if (!rootId) {
    // Not in the bounded window or the loaded history: ask the server for the
    // whole thread once (a valid id only; anything else is simply not found).
    const fetched = validThreadId(id) ? store.threads.get(id) : null;
    if (validThreadId(id) && !fetched) fetchThread(id);
    const state = !validThreadId(id)
      ? "missing"
      : (fetched?.state ?? "loading");
    const blocks = [close, detailHeading("Thread", "thread-detail-title")];
    if (state === "loading")
      blocks.push(
        emptyState("Loading thread…", "Fetching an older conversation."),
      );
    else if (state === "error") {
      const retry = el("button", "Try again", "text-button");
      retry.type = "button";
      retry.dataset.focusKey = "thread-retry";
      retry.addEventListener("click", () => {
        store.threads.delete(id);
        hooks.render();
      });
      blocks.push(emptyState(THREAD_FAILED), retry);
    } else
      blocks.push(
        fetched?.hasMore
          ? emptyState("This message is not shown", THREAD_CUT)
          : emptyState(
              "Thread not found",
              "No message with this id is on the board, or it was removed.",
            ),
      );
    pane.replaceChildren(...blocks);
    return;
  }
  const thread = collectThread(index, rootId);
  // The loaded part of a thread can start at a reply whose parent is older
  // than everything loaded: ask the server for the whole thread once.
  const top = thread[0]?.message;
  const parentMissing = Boolean(top?.replyTo && !index.byId.has(top.replyTo));
  const parentFetch = parentMissing && top ? store.threads.get(top.id) : null;
  if (parentMissing && top && !parentFetch) fetchThread(top.id);
  const openIds = openIdSet();
  const openCount = thread.filter(({ message }) =>
    openIds.has(message.id),
  ).length;
  const root = thread[0]?.message;
  const header = el("div", undefined, "detail-header");
  const tags = el("div", undefined, "detail-tags");
  const task = store.data.tasks.find((t) => t.id === root?.task);
  if (root?.task) tags.append(taskLink(root.task, "mono"));
  else tags.append(el("span", "General", "mono"));
  if (task) tags.append(el("span", taskTitle(task), "thread-subject"));
  const kind = root?.kind ?? "message";
  header.append(
    tags,
    detailHeading(
      `${kind.charAt(0).toUpperCase()}${kind.slice(1)} from ${root?.from}`,
      "thread-detail-title",
    ),
  );
  const count = el("div", undefined, "detail-tags");
  count.append(
    el(
      "span",
      `${thread.length} ${thread.length === 1 ? "message" : "messages"}`,
      "count",
    ),
  );
  if (openCount) count.append(badge(`${openCount} open`, "warning"));
  header.append(count);
  const list = el("ol", undefined, "thread");
  for (const { message, depth } of thread) {
    const target = message.id === id && thread.length > 1;
    const item = el(
      "li",
      undefined,
      `thread-item depth-${Math.min(depth, 2)}${target ? " is-target" : ""}`,
    );
    const card = el("article", undefined, "thread-message");
    card.id = `message-${message.id}`;
    const meta = el("div", undefined, "thread-meta");
    meta.append(
      agentLink(message.from, "thread-from"),
      el("span", "→", "thread-arrow"),
      agentLink(message.to),
      kindMark(message.kind, openIds.has(message.id)),
      timeEl(message.at),
    );
    card.append(meta);
    const open = openIds.has(message.id);
    const review = open ? reviewState(store.data, message.id) : null;
    const settled = settledRequest(store.data, message.id);
    if (open)
      card.append(
        el(
          "p",
          reviewNote(store.data, message.id) ?? "Awaiting answer",
          settled ? "note" : "text-warning",
        ),
      );
    const answer = open && !review ? answerCommand(message) : null;
    if (message.replyTo && !index.byId.has(message.replyTo)) {
      // "Gone" only when the server read the whole thread and the parent
      // is not in it; until then it is just not loaded (and a failed read
      // says so and can be retried).
      const failed = parentFetch?.state === "error";
      const note = el(
        "p",
        parentFetch?.state === "ok"
          ? "Replies to a message that is no longer retained."
          : failed
            ? "Could not load the earlier messages of this thread."
            : "Replies to a message that is not loaded yet.",
        "note",
      );
      card.append(note);
      if (failed && top && message.id === top.id) {
        const retry = el("button", "Try again", "text-button");
        retry.type = "button";
        retry.dataset.focusKey = "thread-parent-retry";
        retry.addEventListener("click", () => {
          store.threads.delete(top.id);
          hooks.render();
        });
        card.append(retry);
      }
    }
    const full = store.fullText.get(message.id);
    const complete = full?.state === "ok" && !full.truncated;
    card.append(
      el("p", full?.state === "ok" ? full.text : message.text, "prose"),
    );
    if (message.textTruncated === true && !complete)
      card.append(shortenedNote(message.id, full));
    const extras = [];
    if (message.reviewCommit)
      extras.push(`Review commit ${message.reviewCommit}`);
    if (message.assignmentId) extras.push(`Assignment ${message.assignmentId}`);
    if (extras.length) card.append(el("p", extras.join(" · "), "note mono"));
    if (answer) {
      const how = el("div", undefined, "answer-command");
      how.append(
        el(
          "p",
          `To answer as ${message.to === "all" ? "one of your agents" : message.to}, run this in the project's terminal with your own text:`,
          "note",
        ),
        commandLine(answer, "the answer command"),
      );
      card.append(how);
    }
    const resend =
      review?.state === "wrong-commit"
        ? resendReviewCommand(
            {
              ...message,
              ...(full?.state === "ok"
                ? { text: full.text, textTruncated: full.truncated }
                : {}),
            },
            review,
          )
        : null;
    if (resend) {
      const how = el("div", undefined, "answer-command");
      how.append(
        el(
          "p",
          `To have the submitted commit reviewed, send the request again as ${message.from}. Check the text first: it may name the old commit.`,
          "note",
        ),
        commandLine(resend, "the command that sends the review request again"),
      );
      card.append(how);
    }
    item.append(card);
    list.append(item);
  }
  const cut = [...store.threads.values()].some(
    (entry) =>
      entry.hasMore && entry.messages.some((message) => message.id === rootId),
  );
  pane.replaceChildren(
    close,
    header,
    ...(cut ? [el("p", THREAD_CUT, "text-warning thread-cut")] : []),
    list,
  );
}
export function renderMessages() {
  syncClear("messages");
  const list = loadedMessages();
  renderMessageList(buildThreadIndex(list), list);
  const found = fetchedThreadMessages();
  renderThreadDetail(
    found.length
      ? buildThreadIndex(mergeMessages(list, found))
      : buildThreadIndex(list),
  );
}
