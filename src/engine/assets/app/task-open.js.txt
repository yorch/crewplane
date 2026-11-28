// Open questions of one task that the snapshot does not list (it lists the
// newest 1,000 of the board): fetched on request through the server's open
// filter, so a task never claims "No open questions." because of the cap.
// Pages walk backwards from the oldest question of the task the snapshot
// already lists (`before=`), so every page is new, and "Load more" continues
// until the server reports no more.
import { aborted, requestMessages } from "./message-fetch.js";
import {
  encodeCursor,
  mergeMessages,
  oldestOf,
  openPath,
  taskOpen,
} from "./messages-core.js";
import { hooks, store } from "./store.js";

const CACHE = 16;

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

/**
 * Asks for the next page of `task`'s open questions: the first one (from the
 * oldest listed) or, with `more`, the one after the last page.
 */
export async function loadTaskOpen(task, more = false) {
  const current = store.taskOpen.get(task);
  if (current?.state === "loading" || current?.loading) return;
  const info = taskOpen(store.data, task);
  const first = !more || !current || current.state !== "ok";
  const oldest = oldestOf(info.listed);
  const cursor = first
    ? oldest
      ? encodeCursor(oldest)
      : null
    : (current?.cursor ?? null);
  if (!first && !cursor) return;
  const previous = first ? { messages: [] } : current;
  store.taskOpen.set(
    task,
    first
      ? {
          state: "loading",
          messages: [],
          hasMore: false,
          cursor: null,
          count: info.count,
        }
      : { ...previous, loading: true },
  );
  while (store.taskOpen.size > CACHE)
    store.taskOpen.delete(store.taskOpen.keys().next().value);
  hooks.render();
  let next;
  try {
    const { ok, body } = await requestMessages(
      openPath({ task, before: cursor }),
    );
    next = ok
      ? {
          state: "ok",
          messages: mergeMessages(
            previous.messages,
            Array.isArray(body?.messages) ? body.messages : [],
          ),
          hasMore: body?.hasMore === true,
          cursor:
            body?.hasMore === true && typeof body?.nextCursor === "string"
              ? body.nextCursor
              : null,
          count: info.count,
        }
      : first
        ? {
            state: "error",
            messages: [],
            hasMore: false,
            cursor: null,
            count: info.count,
          }
        : { ...previous, loading: false, failed: true };
  } catch (error) {
    if (aborted(error)) {
      if (first) store.taskOpen.delete(task);
      else store.taskOpen.set(task, { ...previous, loading: false });
      return;
    }
    next = first
      ? {
          state: "error",
          messages: [],
          hasMore: false,
          cursor: null,
          count: info.count,
        }
      : { ...previous, loading: false, failed: true };
  }
  if (store.taskOpen.has(task)) store.taskOpen.set(task, next);
  hooks.render();
}
