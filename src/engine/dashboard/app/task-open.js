// Open questions of one task that the snapshot does not list (it lists the
// newest 1,000 of the board): fetched on request through the server's open
// filter, so a task never claims "No open questions." because of the cap.
import { aborted, requestMessages } from "./message-fetch.js";
import { mergeMessages, taskOpen } from "./messages-core.js";
import { hooks, store } from "./store.js";

const CACHE = 16;
const PAGE = 100;

/** What was fetched for `task`, if it is still current (the open count is unchanged). */
export function loadedOpen(task) {
  const entry = store.taskOpen.get(task);
  if (!entry) return null;
  if (
    entry.state !== "loading" &&
    entry.count !== taskOpen(store.data, task).count
  ) {
    store.taskOpen.delete(task); // the board moved on: ask again
    return null;
  }
  return entry;
}

export async function loadTaskOpen(task) {
  if (store.taskOpen.get(task)?.state === "loading") return;
  const count = taskOpen(store.data, task).count;
  store.taskOpen.set(task, {
    state: "loading",
    messages: [],
    hasMore: false,
    count,
  });
  while (store.taskOpen.size > CACHE)
    store.taskOpen.delete(store.taskOpen.keys().next().value);
  hooks.render();
  let next;
  try {
    const { ok, body } = await requestMessages(
      `/api/messages?task=${encodeURIComponent(task)}&open=1&limit=${PAGE}`,
    );
    next = ok
      ? {
          state: "ok",
          messages: mergeMessages(
            Array.isArray(body?.messages) ? body.messages : [],
          ),
          hasMore: body?.hasMore === true,
          count,
        }
      : { state: "error", messages: [], hasMore: false, count };
  } catch (error) {
    if (aborted(error)) {
      store.taskOpen.delete(task);
      return;
    }
    next = { state: "error", messages: [], hasMore: false, count };
  }
  if (store.taskOpen.has(task)) store.taskOpen.set(task, next);
  hooks.render();
}
