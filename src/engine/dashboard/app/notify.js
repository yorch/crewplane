// Opt-in alerts. Every snapshot is compared with the previous one by the pure
// rules in notify-core.js; this module only applies the result: a count in the
// tab title and, when the person enabled and allowed them, a browser
// notification. Nothing is requested or shown until an explicit choice, and the
// notification permission is asked for only from a click on "Enable desktop
// alerts" (see requestDesktopPermission).
import { logResource } from "./aux.js";
import {
  alertTarget,
  arrivalFacts,
  createAlertState,
  describeAlerts,
  factsFromSnapshot,
  observe,
  SUPERVISOR_CONFIRM_MS,
  sanitizeAlertPrefs,
  shouldCount,
  shouldNotify,
  supervisorPending,
} from "./notify-core.js";
import {
  ALERTS_KEY,
  browserStorage,
  readAlerts,
  writeAlerts,
} from "./prefs-core.js";
import { hrefFor } from "./route.js";
import { $, store } from "./store.js";
import { setUnseen, unseenCount } from "./title.js";

const state = createAlertState();
let prefs = readAlerts(browserStorage());
const listeners = new Set();

export function alertPrefs() {
  return {
    ...prefs,
    categories: { ...prefs.categories },
  };
}
/** Whether any alert output (title count or desktop notification) is on. */
export function alertsEnabled() {
  return prefs.badge || prefs.desktop;
}
export function saveAlertPrefs(next) {
  prefs = sanitizeAlertPrefs(next);
  writeAlerts(browserStorage(), prefs);
  if (!prefs.badge) setUnseen(0);
  for (const listener of listeners) listener();
}
export function onAlertPrefsChange(listener) {
  listeners.add(listener);
}
export function notificationSupport() {
  try {
    return typeof Notification === "function"
      ? Notification.permission
      : "unsupported";
  } catch {
    return "unsupported";
  }
}
/** Must be called from a click handler; it is the only place permission is asked. */
export async function requestDesktopPermission() {
  if (notificationSupport() === "unsupported") return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return notificationSupport();
  }
}
function looking() {
  return {
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
  };
}
function show(events) {
  const message = describeAlerts(events);
  if (!message) return;
  const situation = { permission: notificationSupport(), ...looking() };
  if (shouldNotify(prefs, situation)) {
    try {
      // A fixed tag replaces the previous alert instead of stacking them.
      const notification = new Notification(message.title, {
        body: message.body,
        tag: "crewplane-alert",
      });
      // Clicking brings this tab forward and opens the view the alert is
      // about. The target is one of a few fixed hashes, never data.
      const target = alertTarget(events);
      notification.onclick = () => {
        try {
          window.focus();
          notification.close();
          window.crewplane?.navigate?.(hrefFor(target.view, target.params));
        } catch {
          // Focus can be refused; the alert has still been seen.
        }
      };
    } catch {
      // Some browsers refuse the constructor; the title count still works.
    }
  }
  if (shouldCount(prefs, looking())) {
    setUnseen(unseenCount() + events.length);
  }
}
// What the page itself says to a screen reader, whatever the alert settings.
let arrivals = createAlertState();
let announcing = null;
function announceArrivals() {
  // The first snapshot after an outage is a new starting point, like a load:
  // the connection still says "disconnected" while it is being applied.
  if ($("connection-wrap").dataset.state === "disconnected") {
    arrivals = createAlertState();
  }
  const events = observe(
    arrivals,
    arrivalFacts(store.data, {
      boardRead: !store.partial && !store.data.boardUnavailable,
    }),
  );
  const message = describeAlerts(events);
  if (!message) return;
  // Emptied first, so the same words are read again for the next arrival.
  const region = $("arrival-status");
  region.textContent = "";
  clearTimeout(announcing);
  announcing = setTimeout(() => {
    region.textContent = message.body;
  }, 100);
}
/** Compare the current snapshot (and control log, once read) with the last. */
export function checkAlerts() {
  if (!store.data) return;
  announceArrivals();
  const facts = factsFromSnapshot(
    store.data,
    logResource.state.data?.entries ?? undefined,
  );
  const events = observe(state, facts, prefs);
  if (events.length) show(events);
  if (supervisorPending(state)) scheduleRecheck();
}
// A supervisor that looks down is only announced when it still does a few
// seconds later and the control log has had time to show a stop request, so
// look again even if nothing else changes.
let recheck = null;
function scheduleRecheck() {
  if (recheck !== null) return;
  recheck = setTimeout(async () => {
    recheck = null;
    await logResource.load({ force: true });
    checkAlerts();
  }, SUPERVISOR_CONFIRM_MS + 500);
}
function clearUnseen() {
  if (document.visibilityState === "visible" && document.hasFocus()) {
    if (unseenCount() !== 0) setUnseen(0);
  }
}
export function initNotify() {
  window.addEventListener("focus", clearUnseen);
  document.addEventListener("visibilitychange", clearUnseen);
  // Turning alerts off (or changing them) in another tab applies here too:
  // the hidden poll and the supervisor recheck follow the stored choice.
  window.addEventListener("storage", (event) => {
    if (event.key !== ALERTS_KEY && event.key !== null) return;
    prefs = readAlerts(browserStorage());
    if (!prefs.badge) setUnseen(0);
    if (!alertsEnabled() && recheck !== null) {
      clearTimeout(recheck);
      recheck = null;
    }
    for (const listener of listeners) listener();
  });
}
