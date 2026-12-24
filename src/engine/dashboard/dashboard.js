// Dashboard entry point: a native ES module (served from 'self', so the strict
// content security policy is unchanged). It wires the modules in ./app/ and
// starts polling; the views live in their own modules.
import { refresh } from "./app/api.js";
import { setFollow } from "./app/audit.js";
import {
  configResource,
  logResource,
  refreshAux,
  usageResource,
} from "./app/aux.js";
import { refreshControls, startControls } from "./app/controls.js";
import { refreshEvidence } from "./app/evidence.js";
import { evidenceLink } from "./app/evidence-link.js";
import {
  applyControls,
  fillFilterOptions,
  wireFilters,
} from "./app/filters.js";
import { startHiddenPoll } from "./app/hidden-poll.js";
import { startLive } from "./app/live.js";
import { liveTuning } from "./app/live-core.js";
import { checkAlerts, initNotify } from "./app/notify.js";
import { initPalette } from "./app/palette.js";
import { initPreferences, openPreferences } from "./app/preferences.js";
import {
  restoreAfterFirstRender,
  startReloadPersistence,
} from "./app/reload-state.js";
import { render } from "./app/render.js";
import { hrefFor, parseHash } from "./app/route.js";
import {
  announceRoute,
  navigate,
  rememberFilters,
  setRouteParams,
  updateNavLinks,
} from "./app/router.js";
import { showActiveView, wireShell } from "./app/shell.js";
import { initShortcuts, openHelp } from "./app/shortcuts.js";
import { $, compactLayout, hooks, stackedLayout, store } from "./app/store.js";
import { storeLayout } from "./app/tasks.js";
import { initTheme, setPalette, setTheme } from "./app/theme.js";
import { date } from "./app/time.js";

// The fragment token is adopted when ./app/api.js loads (before this body runs).
store.route = parseHash(window.location.hash);
hooks.render = render;
hooks.commitSnapshot = (firstLoad) => {
  fillFilterOptions();
  if (firstLoad) {
    applyControls();
    showActiveView();
  }
  render();
  checkAlerts();
  refreshControls();
  // Setup, Usage and the Control log read their own routes; the snapshot
  // changing is the cue to look again (debounced and throttled).
  refreshAux();
};
// What is wrong with the setup (a file, a binary) can change on a quiet board.
hooks.unchanged = () => {
  if (["setup", "overview"].includes(store.route.view))
    configResource.schedule();
};
let configShown = "";
const configSignature = ({ status, data, error }) =>
  JSON.stringify([status, data, error]);
// Runs after the crewplane-graphs event, so the graph viewer has drawn and the
// page has its final height before the saved scroll position is applied.
hooks.afterGraphs = (firstLoad) => {
  if (firstLoad) restoreAfterFirstRender();
};

window.crewplane = {
  formatTime: date,
  evidenceLink,
  hrefFor,
  navigate,
  setParams: setRouteParams,
  get route() {
    return { view: store.route.view, params: { ...store.route.params } };
  },
};
initTheme();
wireFilters();
wireShell();
initShortcuts();
initPalette({
  help: openHelp,
  preferences: openPreferences,
  theme: setPalette,
  brightness: setTheme,
});
initPreferences();
initNotify();
for (const [id, layout] of [
  ["layout-board", "board"],
  ["layout-list", "list"],
])
  $(id).addEventListener("click", () => {
    storeLayout(layout);
    setRouteParams({ layout });
  });
$("audit-follow").addEventListener("change", () => {
  setFollow($("audit-follow").checked);
  render();
});
$("evidence-refresh").addEventListener("click", refreshEvidence);
$("usage-refresh").addEventListener("click", () =>
  usageResource.load({ force: true }),
);
// A finished read re-renders what shows it. A read in flight changes nothing.
for (const [resource, views] of [
  [configResource, null],
  [usageResource, ["usage"]],
  [logResource, ["overview", "audit"]],
])
  resource.onChange((state) => {
    if (state.status === "loading" || !store.data) return;
    if (resource === logResource) checkAlerts();
    if (resource === configResource) {
      const signature = configSignature(state);
      // Only Setup shows when it was read; elsewhere the same answer must not
      // redraw the page, which would drop a text selection.
      if (signature === configShown && store.route.view !== "setup") return;
      configShown = signature;
    }
    if (views === null || views.includes(store.route.view)) render();
  });
for (const query of [compactLayout, stackedLayout])
  query.addEventListener("change", render);
for (const id of ["refresh", "error-retry"])
  $(id).addEventListener("click", () => {
    configResource.load({ force: true });
    return refresh();
  });
window.history.scrollRestoration = "manual";

if (!store.route.valid)
  window.history.replaceState(null, "", hrefFor("overview"));
startReloadPersistence();
rememberFilters();
updateNavLinks();
showActiveView();
announceRoute();
refresh();
startLive();
startHiddenPoll();
startControls();
// Revisions move without the board changing; keep the pins fresh (a server
// without controls is asked once and never again).
setInterval(() => {
  if (!document.hidden) refreshControls();
}, 10000);
// The control log follows new commands, and usage ages out of the hour window,
// only while their view is open and the tab is visible.
let usageTick = 0;
setInterval(() => {
  if (document.hidden) return;
  // New commands are always read (cheap, by cursor); following only decides
  // whether they are inserted under the reader.
  if (store.route.view === "audit") logResource.load();
  if (store.route.view === "usage" && ++usageTick % 6 === 0)
    usageResource.load();
}, 5000);
// Polling is the fallback transport: it pauses only while the event stream is
// delivering (see app/live.js).
setInterval(() => {
  if (!document.hidden && store.mode !== "live") refresh();
}, liveTuning(window.crewplaneLiveTuning).pollMs);
document.addEventListener("visibilitychange", () => {
  // While the stream delivers, a poll on return could only race a newer push.
  if (!document.hidden && store.mode !== "live") refresh();
});
