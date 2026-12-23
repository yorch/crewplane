import { renderAgents } from "./agents.js";
import { runningProcesses } from "./attention-core.js";
import { openAudit, renderAudit } from "./audit.js";
import { configResource } from "./aux.js";
import { healthBadge } from "./badges.js";
import { pendingDecisions } from "./decisions.js";
import { el, link } from "./dom.js";
import { leaveEvidence, openEvidence, renderEvidence } from "./evidence.js";
import { leaveMessages, renderMessages } from "./messages.js";
import {
  unreadableOpen,
  unreadableOpenText,
  waitingCount,
} from "./messages-core.js";
import { renderOverview } from "./overview.js";
import { renderRelationships } from "./relationships.js";
import { applyLateScroll } from "./reload-state.js";
import { hrefFor } from "./route.js";
import { openSetup, renderSetup } from "./setup.js";
import { $, store } from "./store.js";
import { renderSystem } from "./system.js";
import { renderTasks } from "./tasks.js";
import { captureUi, restoreUi } from "./ui-state.js";
import { openUsage, renderUsage } from "./usage.js";

/** What runs and what waits for a person, in the header of every view. */
function renderFleet() {
  const { headless } = store.data;
  const item = (label, value, href, calling = false) => {
    const node = link(
      href,
      undefined,
      `fleet-item${calling ? " is-calling" : ""}`,
    );
    node.dataset.focusKey = `fleet:${label}`;
    node.append(el("span", label), value);
    return node;
  };
  const running = runningProcesses(headless).count;
  const cap = headless?.budgets?.maxParallel;
  const waiting = pendingDecisions().length;
  $("fleet").replaceChildren(
    item(
      "Supervisor",
      healthBadge(headless?.state ?? "unknown"),
      hrefFor("system"),
    ),
    item(
      "Running",
      el("strong", `${running ?? "–"}${cap ? ` of ${cap}` : ""}`),
      hrefFor("agents", { status: "running" }),
    ),
    ...(waiting
      ? [
          item(
            waiting === 1 ? "Decision waiting" : "Decisions waiting",
            el("strong", String(waiting)),
            hrefFor("messages", { filter: "open" }),
            true,
          ),
        ]
      : []),
  );
}
function renderChrome() {
  const setCount = (view, count, label, tone, extra = 0) => {
    const node = document.querySelector(`[data-count="${view}"]`);
    if (!node) return;
    node.hidden = !count && !extra;
    node.className = `nav-count${tone ? ` nav-count-${tone}` : ""}`;
    node.replaceChildren();
    node.removeAttribute("title");
    if (count) node.append(String(count), el("span", ` ${label}`, "sr-only"));
    // Open questions the supervisor counts but this dashboard will not read:
    // never silent, so the badge says so to the eye, the tooltip and a screen reader.
    if (extra) {
      node.append(
        el("span", `${count ? " +" : ""}${extra}!`),
        el(
          "span",
          ` ${count ? "more " : ""}open, not readable here`,
          "sr-only",
        ),
      );
      node.title = unreadableOpenText(store.data);
    }
  };
  const blocked = store.data.tasks.filter((t) => t.state === "blocked").length;
  setCount("tasks", blocked, "blocked", blocked ? "danger" : "");
  const hiddenOpen = unreadableOpen(store.data);
  setCount(
    "messages",
    waitingCount(store.data),
    "open",
    hiddenOpen ? "danger" : "warning",
    hiddenOpen,
  );
  setCount(
    "agents",
    runningProcesses(store.data.headless).count,
    "running",
    "",
  );
  renderFleet();
  const problems = configResource.state.data?.problems?.length ?? 0;
  setCount("setup", problems, "problems", "danger");
}

// Views that read their own data load it when they open, and the gallery
// releases its object URLs when it is left.
const opened = {
  setup: openSetup,
  usage: openUsage,
  audit: openAudit,
  evidence: openEvidence,
};
let lastView = null;
function trackView() {
  const view = store.route.view;
  if (view === lastView) return;
  if (lastView === "evidence") leaveEvidence();
  if (lastView === "messages" || lastView === "tasks") leaveMessages();
  lastView = view;
  opened[view]?.();
}
export function render() {
  if (!store.data) return;
  trackView();
  const ui = captureUi();
  renderChrome();
  const renderer = viewRenderers[store.route.view];
  if (renderer) renderer();
  restoreUi(ui);
  applyLateScroll();
}

const viewRenderers = {
  overview: renderOverview,
  tasks: renderTasks,
  agents: renderAgents,
  messages: renderMessages,
  relationships: renderRelationships,
  system: renderSystem,
  setup: renderSetup,
  usage: renderUsage,
  evidence: renderEvidence,
  audit: renderAudit,
};
