// Requests to GET /api/messages for the pages that read more than the
// snapshot carries. A busy or still-reading server answers 503 with
// Retry-After: it is retried a bounded number of times (see fetchRetry), and
// every request can be aborted when the view that asked for it is left.
import { fetchRetry } from "./messages-core.js";

const active = new Set();
const REQUEST_MS = 15000;

/** Aborts every request still in flight (the view was left). */
export function abortMessageRequests() {
  for (const controller of active) controller.abort();
  active.clear();
}
const anySignal = (...signals) =>
  typeof AbortSignal.any === "function" ? AbortSignal.any(signals) : signals[0];

/**
 * GETs `path` (a `/api/messages` path built by the caller) and returns
 * `{ ok, status, body }`; `body` is the parsed JSON of a successful answer.
 * Rejects with an AbortError when aborted, any other error on a network or
 * parse failure.
 */
export async function requestMessages(path) {
  const controller = new AbortController();
  active.add(controller);
  try {
    const response = await fetchRetry(
      () =>
        window.crewplaneFetch(path, {
          cache: "no-store",
          signal: anySignal(controller.signal, AbortSignal.timeout(REQUEST_MS)),
        }),
      { signal: controller.signal },
    );
    const body = response.ok ? await response.json() : null;
    return { ok: response.ok, status: response.status, body };
  } finally {
    active.delete(controller);
  }
}
export const aborted = (error) => error?.name === "AbortError";
