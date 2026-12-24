import { isCheckpointed } from "./attention-core.js";
import { badge, progressBadge, taskBadge } from "./badges.js";
import { LAYOUT_KEY } from "./config.js";
import {
  closeLink,
  detail,
  detailHeading,
  el,
  emptyState,
  fields,
  firstLine,
  includesText,
  link,
  section,
} from "./dom.js";
import { evidenceLink } from "./evidence-link.js";
import { clearButton, syncClear } from "./filters.js";
import { BOARD_COLUMNS, STATE_GROUPS } from "./labels.js";
import { agentLink, noTasksText, taskLink, taskTitle } from "./links.js";
import {
  answeredNow,
  mergeMessages,
  reviewNote,
  taskCountLabel,
  taskOpen,
} from "./messages-core.js";
import { hrefFor } from "./route.js";
import { $, compactLayout, store } from "./store.js";
import { agentMark, nextStep } from "./task-next-core.js";
import { loadedOpen, loadTaskOpen } from "./task-open.js";
import { timeEl } from "./time.js";
import { commandLine } from "./view-parts.js";

function storedLayout() {
  try {
    const value = window.localStorage.getItem(LAYOUT_KEY);
    return value === "board" || value === "list" ? value : null;
  } catch {
    return null;
  }
}
export function storeLayout(value) {
  try {
    window.localStorage.setItem(LAYOUT_KEY, value);
  } catch {
    // Storage can be disabled; the layout still applies through the URL.
  }
}

function taskLayout() {
  if (store.route.params.layout) return store.route.params.layout;
  return storedLayout() ?? (compactLayout.matches ? "list" : "board");
}
function taskMatches(task, params) {
  if (params.agent && task.owner !== params.agent) return false;
  if (params.phase && task.phase !== params.phase) return false;
  if (params.state) {
    const states = STATE_GROUPS[params.state] ?? [params.state];
    if (!states.includes(task.state)) return false;
  }
  return includesText(
    `${task.id} ${task.title} ${task.goal} ${task.live?.status?.text ?? ""}`,
    params.q,
  );
}
/** The decision about this task, or the agent that must be helped first. */
function agentHelpLink(task) {
  const deciding = task.scheduling.code === "agent-decision";
  return link(
    deciding
      ? hrefFor("messages", { filter: "open" })
      : hrefFor("agents", { agent: task.owner }),
    deciding ? "Go to the decision" : `See agent ${task.owner}`,
  );
}
/** What to do next, with commands to copy; the page never runs them. */
function nextSection(task) {
  const next = nextStep(task, store.data.taskSteps?.[task.id]);
  if (!next) return null;
  const nodes = [el("p", next.text)];
  if (next.reviews.length) {
    const list = el("ul", undefined, "link-list");
    for (const review of next.reviews) {
      const row = el("li");
      row.append(
        link(
          hrefFor("messages", { filter: "all", thread: review.id }),
          review.text,
        ),
      );
      if (review.at) row.append(" ", timeEl(review.at, true));
      list.append(row);
    }
    nodes.push(list);
  }
  if (next.note) nodes.push(el("p", next.note, "note"));
  for (const { label, command } of next.commands)
    nodes.push(
      el("p", label, "field-heading"),
      commandLine(command, `the command: ${label}`),
    );
  return section(next.title, ...nodes);
}
/** Reasons that only point at the report: the report itself says more. */
const REPORT_SAYS_MORE = new Set([
  "scheduled",
  "dependency-blocked",
  "checkpointed",
]);
/** The one thing worth reading about a task before it is opened. */
function whatMatters(task) {
  const report = firstLine(task.live?.status?.text);
  if (!task.live || task.live.accepted || !task.scheduling) return task.goal;
  if (agentMark(task) || REPORT_SAYS_MORE.has(task.scheduling.code))
    return report || task.scheduling.label;
  return task.scheduling.label;
}
/** A strip. In a column the state is said only when it is not the column's. */
function taskCard(task, inColumn) {
  const selected = store.route.params.task === task.id;
  const card = el(
    "article",
    undefined,
    `card${selected ? " is-selected" : ""}`,
  );
  card.dataset.taskId = task.id;
  const title = el(inColumn ? "h3" : "h2", undefined, "card-title");
  const anchor = link(
    hrefFor("tasks", { ...store.route.params, task: task.id }),
    taskTitle(task),
    "card-link",
  );
  anchor.dataset.focusKey = `task:${task.id}`;
  if (selected) anchor.setAttribute("aria-current", "true");
  title.append(anchor);
  const body = el("div", undefined, "card-body");
  const state = el("div", undefined, "card-state");
  if (!inColumn || task.state === "blocked" || isCheckpointed(task))
    state.append(taskBadge(task.state, task));
  const mark = agentMark(task);
  if (mark && task.live && !task.live.accepted)
    state.append(badge(mark.text, mark.tone));
  body.append(title);
  if (inColumn && state.childElementCount) body.append(state);
  body.append(el("p", whatMatters(task), "card-now"));
  const updated = el("span", undefined, "card-updated");
  if (task.live?.status?.at) updated.append(timeEl(task.live.status.at));
  else if (store.data.taskSteps?.[task.id]?.kind === "assign")
    updated.append("Not assigned yet");
  const id = el("span", task.id, "mono card-id");
  const owner = agentLink(task.owner, "card-owner");
  if (inColumn) card.append(id, updated, body);
  else card.append(id, body, state);
  card.append(owner);
  if (!inColumn) card.append(updated);
  return card;
}
/** Trouble first, then in the order they were given. */
const blockedFirst = (tasks) =>
  tasks.toSorted(
    (a, b) => Number(b.state === "blocked") - Number(a.state === "blocked"),
  );
function columns(tasks) {
  return BOARD_COLUMNS.flatMap(([name, states]) => {
    const own = blockedFirst(tasks.filter((t) => states.includes(t.state)));
    if (!own.length && name === "Cancelled") return [];
    const column = el(
      "section",
      undefined,
      `column${own.length ? "" : " is-empty"}`,
    );
    const heading = el("h2", undefined, "column-title");
    heading.append(el("span", name), el("span", String(own.length), "count"));
    column.append(heading, ...own.map((task) => taskCard(task, true)));
    return [column];
  });
}
/** One table-like list: what moves or waits for somebody above what is over. */
const LIST_ORDER = [
  "blocked",
  "review",
  "working",
  "assigned",
  "todo",
  "completed",
  "cancelled",
];
function rows(tasks) {
  const head = el("div", undefined, "list-head");
  head.setAttribute("aria-hidden", "true");
  for (const name of ["ID", "Task", "State", "Owner", "Updated"])
    head.append(el("span", name));
  const rank = (task) => LIST_ORDER.indexOf(task.state);
  return [
    head,
    ...tasks
      .toSorted((a, b) => rank(a) - rank(b))
      .map((task) => taskCard(task, false)),
  ];
}
let revealed = null;
/** Scrolls the board to the strip whose pane was just opened, once. */
function revealSelected(board, id) {
  if (revealed === id) return;
  revealed = id;
  if (!id || !board.hasAttribute("tabindex")) return;
  requestAnimationFrame(() => {
    const card = board.querySelector(".card.is-selected");
    if (!card) return;
    const frame = board.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    if (box.right > frame.right) board.scrollLeft += box.right - frame.right;
    else if (box.left < frame.left) board.scrollLeft -= frame.left - box.left;
  });
}
export function renderTasks() {
  const params = store.route.params;
  const layout = taskLayout();
  for (const [id, value] of [
    ["layout-board", "board"],
    ["layout-list", "list"],
  ])
    $(id).setAttribute("aria-pressed", String(layout === value));
  const filtered = store.data.tasks.filter((task) => taskMatches(task, params));
  $("task-count").textContent =
    `${filtered.length} of ${store.data.tasks.length} tasks`;
  syncClear("tasks");
  const board = $("tasks");
  board.classList.toggle("is-list", layout === "list");
  if (layout === "board") {
    board.setAttribute("role", "region");
    board.setAttribute(
      "aria-label",
      "Task board, scrolls horizontally when columns do not fit",
    );
    board.tabIndex = 0;
    board.dataset.scrollKey = "task-board";
  } else {
    board.removeAttribute("role");
    board.removeAttribute("aria-label");
    board.removeAttribute("tabindex");
    board.removeAttribute("data-scroll-key");
  }
  if (!store.data.tasks.length)
    board.replaceChildren(
      emptyState(...noTasksText(store.data, store.partial)),
    );
  else if (!filtered.length) {
    const empty = emptyState("No tasks match these filters.");
    empty.append(clearButton("tasks"));
    board.replaceChildren(empty);
  } else
    board.replaceChildren(
      ...(layout === "list" ? rows(filtered) : columns(filtered)),
    );
  renderTaskDetail();
  revealSelected(board, params.task);
}
/** A commit, branch or path; null stays null, which reads "Not recorded". */
const code = (value) => (value ? el("span", value, "mono") : null);
/** Whether the card's words about dependencies add to the scheduled list. */
function saysMore(text, scheduled) {
  if (!scheduled.length) return true;
  if (text.startsWith("None listed")) return false;
  const rest = scheduled.reduce(
    (left, { taskId }) => left.replaceAll(taskId, ""),
    text,
  );
  return /[\p{L}\p{N}]/u.test(rest);
}
function relatedMessages(taskId) {
  return store.data.messages.filter((message) => message.task === taskId);
}
function renderTaskDetail() {
  const pane = $("task-detail");
  const split = $("tasks-split");
  const id = store.route.params.task;
  split.classList.toggle("has-detail", Boolean(id));
  pane.hidden = !id;
  if (!id) {
    pane.replaceChildren();
    return;
  }
  const closeHref = hrefFor("tasks", {
    ...store.route.params,
    task: undefined,
  });
  pane.setAttribute("aria-labelledby", "task-detail-title");
  const task = store.data.tasks.find((candidate) => candidate.id === id);
  const orphan = (store.data.orphanAssignments ?? []).find(
    (candidate) => candidate.task === id,
  );
  if (!task && orphan) {
    const owner = orphan.assignment?.owner;
    const actions = el("div", undefined, "detail-actions");
    if (owner)
      actions.append(
        link(hrefFor("agents", { agent: owner }), `Agent ${owner}`),
      );
    actions.append(
      link(hrefFor("messages", { filter: "all", q: id }), "Messages"),
      link(hrefFor("runs", { task: id }), "Runs for this task"),
    );
    pane.replaceChildren(
      closeLink(closeHref, "Close task details"),
      detailHeading(id, "task-detail-title"),
      emptyState(
        `Assigned to ${owner ?? "an unknown agent"}, but it has no task card.`,
        `Add ${store.data.tasksPath ?? "TASKS_PATH"}/${id}.md so its goal and scope can be shown here.`,
      ),
      actions,
    );
    return;
  }
  if (!task) {
    pane.replaceChildren(
      closeLink(closeHref, "Close task details"),
      detailHeading(id, "task-detail-title"),
      emptyState(
        "This task is not in the current snapshot.",
        "It may have been renamed or removed from the tasks folder.",
      ),
    );
    return;
  }
  const nodes = [closeLink(closeHref, "Close task details")];
  const header = el("div", undefined, "detail-header");
  const titleLine = el("div", undefined, "detail-tags");
  const state = taskBadge(task.state, task);
  titleLine.append(el("span", task.id, "mono"), state);
  header.append(
    titleLine,
    detailHeading(taskTitle(task), "task-detail-title"),
    el("p", task.goal, "task-lead"),
    fields([
      ["Owner", agentLink(task.owner)],
      ["Phase", task.phase === "unphased" ? "None" : task.phase],
    ]),
  );
  nodes.push(header);
  const mark = agentMark(task);
  if (mark) {
    const tag = el("p");
    tag.append(badge(mark.text, mark.tone), ` ${task.scheduling.label}.`);
    const way = el("p");
    way.append(agentHelpLink(task));
    nodes.push(section("The agent", tag, way));
  }
  const next = nextSection(task);
  if (next) nodes.push(next);

  const live = task.live;
  const progress = el("div");
  if (live?.status) {
    const reported = progressBadge(live.status.state, true, task);
    progress.append(
      el("p", live.status.text, "prose"),
      fields([
        // The header says it already unless the two differ.
        ...(reported.textContent === state.textContent
          ? []
          : [["Reported", reported]]),
        ["Updated", timeEl(live.status.at)],
        ["Commit", code(live.status.commit)],
      ]),
    );
    if (live.status.checkpointed)
      progress.append(el("p", "Checkpointed for a safe handover.", "note"));
    if (live.status.revisionRequestId)
      progress.append(
        el(
          "p",
          `Revision request ${live.status.revisionRequestId}${live.status.revisionCommit ? ` · ${live.status.revisionCommit}` : ""}`,
          "note",
        ),
      );
  } else
    progress.append(
      el("p", `Documented status: ${task.documentedStatus}`, "prose"),
    );
  if (task.scheduling?.label && !mark)
    progress.append(el("p", `${task.scheduling.label}.`, "note"));
  if (live?.status)
    progress.append(
      el(
        "p",
        "Updates reflect reported progress; they do not prove a harness is running.",
        "note",
      ),
    );
  nodes.push(
    section(
      live?.accepted
        ? "Last report before acceptance"
        : live?.status
          ? "Latest report"
          : "Status",
      progress,
    ),
  );

  if (live?.accepted) {
    nodes.push(
      section(
        "Acceptance",
        fields([
          ["Commit", code(live.accepted.commit)],
          ["Source commit", code(live.accepted.sourceCommit)],
          ["Accepted", timeEl(live.accepted.at)],
        ]),
        el("p", live.accepted.text, "prose"),
        el(
          "p",
          "Acceptance can cover a bounded slice; task notes retain the remaining scope. What reviewers found is in the task's messages.",
          "note",
        ),
      ),
    );
  }

  const dependencies = el("div");
  const scheduled = live?.scheduling?.dependsOn ?? [];
  if (scheduled.length) {
    const list = el("ul", undefined, "dependency-list");
    for (const { taskId, require } of scheduled) {
      const row = el("li");
      const other = store.data.tasks.find((t) => t.id === taskId);
      row.append(
        taskLink(taskId, "mono"),
        el(
          "span",
          other ? taskTitle(other) : "Not in this snapshot",
          `dependency-title${other ? "" : " is-unknown"}`,
        ),
      );
      if (other) row.append(taskBadge(other.state, other));
      row.append(el("span", `requires ${require}`, "note"));
      list.append(row);
    }
    dependencies.append(list);
  }
  if (saysMore(task.dependencies, scheduled))
    dependencies.append(el("p", task.dependencies, "prose"));
  nodes.push(section("Dependencies", dependencies));

  const messages = relatedMessages(task.id);
  const info = taskOpen(store.data, task.id);
  const fetched = loadedOpen(task.id);
  const answered = answeredNow(store.data, store.openOlder);
  const open = mergeMessages(
    info.listed,
    fetched?.state === "ok"
      ? fetched.messages.filter((m) => !answered.has(m.id))
      : [],
  );
  // How many open questions the task has that this list does not show: exact
  // from the snapshot's per-task table, unknown when that table was cut.
  const remaining =
    fetched?.state === "ok" && !fetched.hasMore
      ? 0
      : info.count === null
        ? null
        : Math.max(0, info.count - open.length);
  const conversations = el("div");
  if (open.length) {
    const list = el("ul", undefined, "link-list");
    for (const message of open) {
      const row = el("li");
      row.append(
        link(
          hrefFor("messages", { filter: "open", thread: message.id }),
          `${message.from}: ${firstLine(message.text, 100)}`,
        ),
      );
      const about = reviewNote(store.data, message.id);
      if (about) row.append(el("p", about, "note"));
      list.append(row);
    }
    conversations.append(list);
  }
  if (remaining === 0 && !open.length)
    conversations.append(el("p", "No open questions.", "note"));
  else if (remaining !== 0) {
    const loading = fetched?.state === "loading" || fetched?.loading === true;
    const paged = fetched?.state === "ok";
    conversations.append(
      el(
        "p",
        paged
          ? `Showing ${open.length} of ${info.count ?? "more than"} open questions of this task; more exist.`
          : remaining === null
            ? "This task may have more open questions than the snapshot lists."
            : `${remaining} open ${remaining === 1 ? "question is" : "questions are"} not listed.`,
        "note",
      ),
    );
    const more = paged && fetched.hasMore;
    if (!paged || more) {
      const load = el(
        "button",
        loading
          ? "Loading…"
          : fetched?.state === "error" || fetched?.failed
            ? "Could not load. Try again"
            : more
              ? "Load more"
              : remaining === null
                ? "Look for open questions"
                : `Load ${remaining === 1 ? "it" : "them"}`,
        "text-button",
      );
      load.type = "button";
      load.dataset.focusKey = "task-open-load";
      if (loading) load.setAttribute("aria-disabled", "true");
      load.addEventListener("click", () => {
        if (!loading) loadTaskOpen(task.id, more);
      });
      conversations.append(load);
    }
  }
  const actions = el("div", undefined, "detail-actions");
  actions.append(
    link(
      hrefFor("messages", { filter: "all", q: task.id }),
      `All messages (${taskCountLabel(store.data, task.id, messages.length)})`,
    ),
    link(hrefFor("runs", { task: task.id }), "Runs for this task"),
    ...[evidenceLink(task.id)].filter(Boolean),
  );
  conversations.append(actions);
  nodes.push(section("Questions, runs and evidence", conversations));

  const workspaceRows = [
    ["Base commit", code(live?.assignment?.baseCommit)],
    ["Assigned", live?.assignment ? timeEl(live.assignment.at) : null],
    ["Branch", code(live?.claim?.branch)],
    ["Worktree", code(live?.claim?.worktree)],
  ];
  const workspace = el("div");
  workspace.append(
    live?.assignment || live?.claim
      ? fields(workspaceRows)
      : el("p", "Not assigned, so it has no base commit or worktree.", "note"),
  );
  if (live?.scope?.paths?.length) {
    const scope = el("ul", undefined, "path-list");
    scope.append(...live.scope.paths.map((path) => el("li", path, "mono")));
    workspace.append(el("p", "Scope paths", "field-heading"), scope);
  }
  if (live?.assignment?.text)
    workspace.append(
      detail("Assignment brief", live.assignment.text, `assign-${task.id}`),
    );
  workspace.append(detail("Whole task card", task.markdown, task.id));
  nodes.push(section("Assignment and workspace", workspace));
  pane.replaceChildren(...nodes);
}
