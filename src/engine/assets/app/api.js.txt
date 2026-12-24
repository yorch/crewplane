import { el } from "./dom.js";
import {
  applyHeartbeat,
  contentSignature,
  heartbeatOf,
} from "./heartbeat-core.js";
import { retainOpen, retainSlidOut } from "./messages-core.js";
import { failureText, readErrorMessage } from "./resource.js";
import { $, hooks, store } from "./store.js";
import { clock, date, paintHeartbeat, refreshRelativeTimes } from "./time.js";

// Per-launch session: the printed URL carries `#token=…` (a fragment, so no
// server, log or Referer ever sees it). Keep it in sessionStorage (scoped to
// this origin, unlike a cookie), strip it from the URL and send it as a header.
// The optional operator-controls URL also carries `controls=…`; it is handled
// the same way, kept apart from the read session, and only ever sent to
// POST /api/control.
const SESSION_KEY = "crewplane-session";
const CONTROLS_KEY = "crewplane-controls";
let sessionToken = null;
let controlsToken = null;
try {
  sessionToken = window.sessionStorage.getItem(SESSION_KEY);
  controlsToken = window.sessionStorage.getItem(CONTROLS_KEY);
} catch {
  // Storage may be blocked; the in-memory tokens below still work for this tab.
}
const paramPattern = (name) =>
  new RegExp(`(^#|[?&])${name}=([A-Za-z0-9_-]{16,128})(?=&|$)`);
// Removes `name=value` from a fragment, keeping the rest of the route.
function stripParam(hash, name) {
  return hash
    .slice(1)
    .replace(
      new RegExp(`(^|[?&])${name}=[A-Za-z0-9_-]{16,128}(&|$)`),
      (_all, pre, post) =>
        pre === "" ? "" : pre === "?" ? (post ? "?" : "") : post ? "&" : "",
    );
}
// Adopts `token=` and `controls=` fragment parameters (`#token=T`,
// `#token=T&controls=C`, `#token=T&/tasks`, `#/tasks&token=T`,
// `#/tasks?q=x&token=T`), removes them from the URL and keeps the rest of the
// route. Returns true when a session token was adopted.
export function adoptFragmentToken() {
  const hash = window.location.hash;
  const match = paramPattern("token").exec(hash);
  const controls = paramPattern("controls").exec(hash);
  if (!match && !controls) return false;
  if (match) {
    sessionToken = match[2];
    try {
      window.sessionStorage.setItem(SESSION_KEY, sessionToken);
    } catch {
      // Memory only.
    }
  }
  if (controls) {
    controlsToken = controls[2];
    try {
      window.sessionStorage.setItem(CONTROLS_KEY, controlsToken);
    } catch {
      // Memory only.
    }
  }
  let rest = hash;
  if (match) rest = `#${stripParam(rest, "token")}`;
  if (controls) rest = `#${stripParam(rest, "controls")}`;
  rest = rest.slice(1);
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ""}`,
  );
  if (controls) window.dispatchEvent(new Event("crewplane-controls-token"));
  return Boolean(match);
}
adoptFragmentToken();
export const hasControlsToken = () => controlsToken !== null;
// The controls token leaves this module only inside the header of a request to
// the control endpoint; it is never written to the DOM, URL or the log.
export function controlFetch(body, options = {}) {
  const headers = new Headers({
    "content-type": "application/json",
    "x-crewplane-token": controlsToken ?? "",
  });
  if (sessionToken) headers.set("x-crewplane-session", sessionToken);
  return fetch("/api/control", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    // An unanswered request must end, so its result can be looked up instead.
    signal: AbortSignal.timeout(15000),
    ...options,
  });
}
window.crewplaneFetch = (url, options = {}) => {
  const headers = new Headers(options.headers);
  if (sessionToken) headers.set("x-crewplane-session", sessionToken);
  return fetch(url, { ...options, headers });
};

async function snapshotError(response) {
  const error = new Error(`Dashboard data unavailable (${response.status}).`);
  try {
    const body = await response.json();
    if (typeof body?.error === "string") error.message = body.error;
    if (body?.supervision?.boardUnavailable === true)
      error.supervision = body.supervision;
  } catch {
    // Non-JSON failures keep the status code.
  }
  return error;
}
/**
 * The board cannot be read but the agents can: show them, so they can still be
 * halted. A board shown earlier stays on the page as the last one received.
 */
function applySupervision(supervision) {
  const signature = `supervision:${contentSignature(supervision)}`;
  if (signature === store.fingerprint) {
    beat(heartbeatOf(supervision));
    return;
  }
  const firstLoad = !store.data;
  store.partial = firstLoad || store.partial;
  store.data = store.partial
    ? supervision
    : {
        ...store.data,
        boardUnavailable: true,
        headless: supervision.headless,
        watchdog: supervision.watchdog,
        decisions: supervision.decisions,
      };
  // Never equal to a real snapshot's, so the next one is always rendered.
  store.fingerprint = signature;
  hooks.commitSnapshot(firstLoad);
}
/** The supervisor is still there: its newer times show without a render. */
function beat(heartbeat) {
  if (applyHeartbeat(store.data, heartbeat)) paintHeartbeat(heartbeat);
}
function hideBanner() {
  // The button goes with the banner; a keyboard user keeps a place on the page.
  if ($("error-banner").contains(document.activeElement))
    $("view-title").focus({ preventScroll: true });
  $("error").hidden = true;
  $("error-banner").hidden = true;
}
function setConnection(state, text) {
  $("connection-wrap").dataset.state = state;
  if ($("connection").textContent !== text) $("connection").textContent = text;
}
// The transport shows beside the check time ("Checked 10:00:01 · live updates"),
// so the primary "Live" / "Disconnected" status and its banner are unchanged.
const modeLabel = { live: "live updates", polling: "polling" };
let checkedAt = null;
function paintChecked() {
  if (checkedAt === null) return;
  $("connection-time").textContent =
    `Checked ${checkedAt} · ${modeLabel[store.mode]}`;
}
/** The server asked the page to poll (the board is too large to push). */
export function markResync() {
  store.resyncs += 1;
  $("connection-wrap").dataset.resync = String(store.resyncs);
}
export function setMode(mode) {
  store.mode = mode;
  $("connection-wrap").dataset.mode = mode;
  if ($("connection-wrap").dataset.state === "live") paintChecked();
}
// A stream heartbeat proves the retained snapshot is still current.
export function markFresh(at, heartbeat) {
  if (!store.data) return;
  const ms = Date.parse(at);
  if (Number.isFinite(ms)) {
    if (ms < store.appliedAt) return;
    store.appliedAt = ms;
  }
  store.lastSuccess = Date.now();
  beat(heartbeat);
  hooks.unchanged();
  // A quiet board sends only heartbeats; its "5m ago" texts must still age.
  refreshRelativeTimes();
  setConnection("live", "Live");
  checkedAt = clock(at);
  paintChecked();
  hideBanner();
}
/**
 * Applies a snapshot. A pushed one (`stream`) older than what the page already
 * shows (a newer poll answered first) is dropped, so "Checked" never goes back
 * in time. Returns false when it was dropped.
 */
export function applySnapshot(next, { stream = false } = {}) {
  const at = Date.parse(next?.updatedAt);
  if (stream && store.data && Number.isFinite(at) && at < store.appliedAt)
    return false;
  store.applied += 1;
  // Nothing seen so far came from the board: this is its first snapshot.
  if (store.partial) {
    store.data = undefined;
    store.partial = false;
  }
  const signature = contentSignature(next);
  const firstLoad = !store.data;
  const previous = store.data;
  if (signature !== store.fingerprint) {
    // Keep the history paged in below the window gap-free as it slides.
    retainSlidOut(store.older, previous, next);
    retainOpen(store.openOlder, previous, next);
    store.data = next;
    try {
      hooks.commitSnapshot(firstLoad);
    } catch (error) {
      // Keep the last good snapshot as the source of truth and force the next
      // successful snapshot to re-render, even if its content matches.
      store.data = previous;
      store.fingerprint = undefined;
      if (previous) {
        try {
          hooks.render();
        } catch {
          // The original error is more useful than a secondary render failure.
        }
      }
      throw error;
    }
    window.crewplaneGraphSnapshot = {
      graphs: store.data.graphs,
      models: store.data.graphModels,
      coverage: store.data.graphCoverage,
    };
    window.dispatchEvent(
      new CustomEvent("crewplane-graphs", {
        detail: window.crewplaneGraphSnapshot,
      }),
    );
    store.fingerprint = signature;
    // The graph viewer (a separate module) draws synchronously in the event
    // above, so anything that depends on final page height belongs here.
    hooks.afterGraphs?.(firstLoad);
  } else {
    beat(heartbeatOf(next));
    hooks.unchanged();
  }
  if (Number.isFinite(at)) store.appliedAt = Math.max(store.appliedAt, at);
  store.lastSuccess = Date.now();
  refreshRelativeTimes();
  setConnection("live", "Live");
  checkedAt = clock(next.updatedAt);
  paintChecked();
  hideBanner();
  return true;
}
/**
 * No current snapshot. `answered` says the server itself reported it: when only
 * the board cannot be read, the dashboard is connected and says so.
 */
export function showDisconnected(
  message,
  retry = "every 5s",
  { answered = false } = {},
) {
  if (answered && store.data?.boardUnavailable)
    setConnection("partial", "Board unreadable");
  else setConnection("disconnected", "Disconnected");
  refreshRelativeTimes();
  // A missing or old session never becomes valid by itself.
  const expired = message === readErrorMessage(401);
  $("connection-time").textContent = expired
    ? "New URL needed"
    : `Retrying ${retry}`;
  const context = store.data?.boardUnavailable
    ? `Agents and their controls are current; ${store.partial ? "tasks and messages are not shown" : `tasks and messages are from ${date(store.lastSuccess)}`}.`
    : store.lastSuccess
      ? `Showing the last snapshot from ${date(store.lastSuccess)}; it may be out of date.`
      : "No snapshot has been received yet.";
  const text = `${message} ${context}${expired ? "" : ` Retrying ${retry}.`}`;
  if ($("error").textContent !== text)
    $("error").replaceChildren(
      el("strong", message),
      text.slice(message.length),
    );
  $("error-retry").hidden = expired;
  $("error-banner").hidden = false;
  $("error").hidden = false;
  if (!store.data)
    $("loading").textContent = expired
      ? "Nothing can be shown without a valid session."
      : `Waiting for the dashboard server. Retrying ${retry}.`;
}
export async function refresh({ signal } = {}) {
  if (store.busy) return;
  store.busy = true;
  $("refresh").setAttribute("aria-busy", "true");
  // A snapshot pushed while this request was in flight is newer than its
  // answer: the answer (or failure) is dropped instead of overwriting it.
  const started = store.applied;
  let next;
  try {
    const response = await window.crewplaneFetch("/api/snapshot", {
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(10000), signal])
        : AbortSignal.timeout(10000),
    });
    if (!response.ok) throw await snapshotError(response);
    next = await response.json();
  } catch (error) {
    // A read the caller itself cancelled (alerts turned off) says nothing
    // about the connection.
    if (!signal?.aborted && store.applied === started) {
      if (error?.supervision)
        try {
          applySupervision(error.supervision);
        } catch {
          // The banner below still says what is wrong.
        }
      showDisconnected(failureText(error), undefined, {
        answered: Boolean(error?.supervision),
      });
    }
    return;
  } finally {
    store.busy = false;
    $("refresh").removeAttribute("aria-busy");
  }
  if (store.applied !== started) return;
  try {
    applySnapshot(next);
  } catch (error) {
    showDisconnected(`Render failed: ${error.message}`);
  }
}
