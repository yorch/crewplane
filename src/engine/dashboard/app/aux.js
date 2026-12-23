// The read-only data routes behind Setup, Usage and the Control log, held as
// shared resources so the Overview can use the same answers (configuration
// problem count, refused commands) without a second request. They load when a
// view opens and when the snapshot content changes (debounced and throttled),
// never on every poll.
import {
  emptyLog,
  logPath,
  logWasReset,
  mergeLog,
  mergeOlder,
  olderPath,
  seqPath,
} from "./audit-core.js";
import { createResource, readJson } from "./resource.js";
import { store } from "./store.js";

export const configResource = createResource({
  path: "/api/config",
  minIntervalMs: 15000,
});
export const usageResource = createResource({
  path: "/api/usage",
  minIntervalMs: 20000,
});

// The control log is read from the start once (the newest window), then by
// cursor: each answer is folded into one ascending list (see audit-core.js).
// Older pages (`before`) and a single deep-linked command are read on request.
// Every read of the log is serialized, so an older page can never be lost to a
// cursor read that started from the list as it was before it.
let log = emptyLog();
let serial = Promise.resolve();
const exclusive = (task) => {
  const run = serial.then(task, task);
  serial = run.catch(() => {});
  return run;
};
/** The one deep-linked command that is older than the loaded list, looked up on its own. */
let looked = { seq: null, status: "idle", entry: null };
export const lookedUp = () => looked;
export const logResource = createResource({
  path: "/api/control-log",
  minIntervalMs: 8000,
  fetchJson: () =>
    exclusive(async () => {
      let body = await readJson(logPath(log));
      let replace = log.cursor === null;
      if (logWasReset(log, body)) {
        body = await readJson(logPath(emptyLog()));
        replace = true;
        looked = { seq: null, status: "idle", entry: null };
      }
      // A cursor read can have more than one page of news.
      let model = mergeLog(log, body, { replace });
      for (let page = 0; body?.hasMore === true && page < 4; page++) {
        body = await readJson(logPath(model));
        model = mergeLog(model, body, { replace: false });
      }
      log = model;
      return model;
    }),
});

/** Loads the next older page in front of the list; `{ ok, message? }`, never throws. */
export function loadOlderLog() {
  return exclusive(async () => {
    const path = olderPath(log);
    if (path === null) return { ok: true };
    try {
      log = mergeOlder(log, await readJson(path));
      logResource.setData(log);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        message: error?.message ?? "The older commands could not be read.",
      };
    }
  });
}

/**
 * Looks up one command that may be in the history but is not loaded. The
 * answer lands in `lookedUp()`; the list itself is not changed (a hole would
 * make the next older page skip entries).
 */
export function lookUpCommand(seq, force = false) {
  const path = seqPath(seq);
  if (
    path === null ||
    (!force && looked.seq === seq && looked.status === "loading")
  )
    return Promise.resolve();
  looked = { seq, status: "loading", entry: null };
  return exclusive(async () => {
    try {
      const body = await readJson(path);
      const entry = (Array.isArray(body?.entries) ? body.entries : []).find(
        (item) => item?.seq === seq,
      );
      if (looked.seq === seq)
        looked = entry
          ? { seq, status: "found", entry }
          : { seq, status: "gone", entry: null };
    } catch (error) {
      if (looked.seq === seq)
        looked = {
          seq,
          status: "error",
          entry: null,
          message: error?.message ?? "The command could not be read.",
        };
    }
    logResource.setData(log);
  });
}

/**
 * What was asked and answered for the one decision on screen, read by command
 * id when its details open and forgotten when they close.
 */
let decided = { id: null, status: "idle", decision: null, message: null };
export const decisionShown = () => decided;
export function forgetDecision() {
  decided = { id: null, status: "idle", decision: null, message: null };
}
/**
 * Reads one decision; `decisionShown()` then holds it. Never throws. `again`
 * keeps the earlier answer on screen until the new one is there.
 */
export async function loadDecision(id, { again = false } = {}) {
  const mine = {
    ...{ id, status: "loading", decision: null, message: null },
    ...(again ? decided : {}),
  };
  decided = mine;
  let answer;
  try {
    const body = await readJson(`/api/control-log/decision?id=${id}`);
    answer = {
      ...mine,
      status: body?.decision ? "recorded" : (body?.status ?? "unreadable"),
      decision: body?.decision ?? null,
    };
  } catch (error) {
    answer = { ...mine, status: "error", message: error?.message ?? null };
  }
  // Other details were opened meanwhile.
  if (decided !== mine) return;
  decided = answer;
  logResource.setData(log);
  // The supervisor publishes the outcome just before it writes the record.
  if (!again && answer.status === "absent")
    setTimeout(() => {
      if (decided === answer) recheckDecision();
    }, 3000);
}
/** A record that was missing may have been written since: look again. */
export function recheckDecision() {
  if (decided.status === "absent" || decided.status === "unreadable")
    loadDecision(decided.id, { again: true });
}

/** Called when a snapshot with new content was applied. */
export function refreshAux() {
  recheckDecision();
  for (const resource of [configResource, logResource]) {
    if (resource.state.status === "idle") resource.load();
    else resource.schedule();
  }
  if (store.route.view === "usage") usageResource.schedule();
}
