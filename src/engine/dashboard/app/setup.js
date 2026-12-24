// Setup & config (#/setup): what /api/config says is installed, in plain
// language, with a doctor-style problem list and the exact commands to run in a
// terminal. Everything here is read-only: the commands are shown (and can be
// copied) but the page never runs them, and no binary is executed by the
// server either. All server text is set with textContent.

import { configResource } from "./aux.js";
import { badge } from "./badges.js";
import {
  budgetRows,
  describeProblem,
  describeWarning,
  digestFacts,
  laneRows,
  loadedLast,
  nextSteps,
  reloadNote,
  rolesNote,
  stateInfo,
  stopFirst,
  supervisorIdle,
  truncationNotes,
} from "./config-core.js";
import { copyButton } from "./copy.js";
import { el, emptyState, fields, link } from "./dom.js";
import { hrefFor } from "./route.js";
import { $, store } from "./store.js";
import { dataTable } from "./tables.js";
import { timeEl } from "./time.js";
import {
  commandList,
  errorPanel,
  loadingNote,
  panel,
  staleNote,
} from "./view-parts.js";

const retry = () => configResource.load({ force: true });

function statusPanel(config) {
  const info = stateInfo(config);
  const verdict = el("p", undefined, "setup-verdict");
  verdict.append(el("strong", info.headline), ` ${info.text}`);
  const nodes = [verdict];
  if (config.legacyLayout === true)
    nodes.push(
      el(
        "p",
        "An older supervisor layout is present in the project store (LEGACY_LAYOUT).",
        "text-warning",
      ),
    );
  return panel(
    "setup-status-heading",
    "Installed configuration",
    nodes,
    badge(info.label, info.tone),
  );
}
function commandsPanel(config) {
  const steps = nextSteps(config, store.data?.headless?.state);
  if (!steps.length) return null;
  return panel(
    "setup-commands-heading",
    "What to do next",
    [commandList(steps, "next")],
    el(
      "span",
      "Run these in a terminal in the project. The dashboard never runs them.",
      "count",
    ),
  );
}

/** A problem or a warning: what it is, the agent it stops, its code. */
function problemHead(title, tone, code, lane) {
  const head = el("div", undefined, "problem-head");
  head.append(badge(title, tone));
  if (lane)
    head.append(link(hrefFor("agents", { agent: lane }), lane, "agent-name"));
  head.append(el("code", code, "problem-code mono"));
  return head;
}
function problemItem(problem) {
  const info = describeProblem(problem);
  const item = el("li", undefined, "problem-item");
  item.dataset.code = info.code;
  const body = el("div", undefined, "problem-body");
  if (info.message) body.append(el("p", info.message, "problem-message"));
  if (info.advice) body.append(el("p", info.advice, "note"));
  const run = el("p", undefined, "problem-run");
  run.append(el("span", "Then run "));
  info.commands.forEach((step, index) => {
    if (index) run.append(el("span", " or "));
    run.append(el("code", step.command, "command-text"));
  });
  body.append(run);
  if (stopFirst(info.commands, store.data?.headless?.state) !== info.commands)
    body.append(el("p", "Stop the supervisor first (crewplane stop).", "note"));
  item.append(
    problemHead(
      info.title,
      info.known ? "danger" : "warning",
      info.code,
      info.lane,
    ),
    body,
  );
  return item;
}
function warningItem(warning) {
  const item = el("li", undefined, "problem-item");
  item.dataset.code = warning.code;
  item.append(problemHead(warning.text, "warning", warning.code));
  if (warning.detail)
    item.append(el("p", warning.detail, "problem-body problem-message"));
  return item;
}
function problemsPanel(config) {
  const problems = config.problems ?? [];
  const warnings = (config.warnings ?? []).map(describeWarning);
  const nodes = [];
  if (!problems.length)
    nodes.push(
      config.state === "valid"
        ? el(
            "p",
            `The configuration has no problems${warnings.length ? ", but see the warnings below" : ""}. crewplane doctor also checks the board, the supervisor's files and updates.`,
            "setup-lead",
          )
        : el("p", "No individual problems were listed.", "setup-lead"),
    );
  if (problems.length || warnings.length) {
    const list = el("ol", undefined, "problem-list");
    list.append(...problems.map(problemItem), ...warnings.map(warningItem));
    nodes.push(list);
  }
  for (const text of truncationNotes(config).filter((n) => /problems/.test(n)))
    nodes.push(el("p", text, "text-warning"));
  return panel(
    "setup-problems-heading",
    "Problems",
    nodes,
    el(
      "span",
      [
        problems.length
          ? `${problems.length}${config.problemsTruncated ? "+" : ""}`
          : "None",
        warnings.length &&
          `${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}`,
      ]
        .filter(Boolean)
        .join(", "),
      "count",
    ),
  );
}

/** The agent's name, and its state only where that is not "enabled and fine". */
function laneName(row) {
  const name = el("div", undefined, "lane-name");
  name.append(link(hrefFor("agents", { agent: row.id }), row.id, "agent-name"));
  if (!row.valid) name.append(badge("Invalid", "danger"));
  else if (row.binary.tone !== "success")
    name.append(badge(row.binary.text, row.binary.tone));
  if (row.valid && row.instructions === "Invalid")
    name.append(badge("Instructions invalid", "danger"));
  if (!row.enabled) name.append(badge("Disabled", "neutral"));
  return name;
}
/** "8 (default)" with the part that repeats on most rows kept quiet. */
function limitCell(row, label) {
  const value = row.caps.find(([name]) => name === label)?.[1];
  if (!value) return null;
  const own = value.replace(" (default)", "");
  if (own === value) return value;
  const cell = el("span", own);
  cell.append(el("span", " (default)", "limit-default"));
  return cell;
}
const LIMITS = ["Runs per hour", "Minutes per run", "Cost per run"];
function laneCells(row) {
  return [
    laneName(row),
    row.role,
    row.harness,
    row.valid && !row.model
      ? el("span", "Set by the harness", "is-unknown")
      : row.model,
    row.permissions,
    ...LIMITS.map((label) => limitCell(row, label)),
  ];
}
function laneDetailCells(row) {
  const env = row.valid
    ? row.passEnv.length
      ? el("span", row.passEnv.join(", "), "env-names")
      : el("span", "None", "is-unknown")
    : null;
  const binary = el("div", undefined, "binary-status");
  binary.append(badge(row.binary.text, row.binary.tone));
  if (row.binary.detail)
    binary.append(el("span", row.binary.detail, "binary-detail"));
  return [
    link(hrefFor("agents", { agent: row.id }), row.id, "agent-name"),
    row.instructions,
    env,
    binary,
    row.usageCoverage,
  ];
}
function laneDetails(rows) {
  const node = el("details", undefined, "disclosure lane-details");
  node.dataset.key = "setup-lane-details";
  node.append(
    el("summary", "Instructions, environment and harness programs"),
    dataTable({
      label: "Instructions, environment and harness programs",
      columns: [
        "Agent",
        "Instructions",
        "Passed env names",
        "Harness program",
        "Usage coverage",
      ],
      rows: rows.map((row) => ({ key: row.id, cells: laneDetailCells(row) })),
      className: "lane-details-table",
    }),
    el(
      "p",
      "Environment variables are listed by name only; values are never read or shown.",
      "note",
    ),
  );
  return node;
}
function lanesPanel(config) {
  const rows = laneRows(config);
  const nodes = [];
  if (!rows.length)
    nodes.push(
      emptyState(
        "No agents are configured.",
        "Agents appear here once a configuration with agents is installed.",
      ),
    );
  else
    nodes.push(
      dataTable({
        label: "Configured agents",
        columns: [
          "Agent",
          "Role",
          "Harness",
          "Model",
          "Permissions",
          ...LIMITS,
        ],
        rows: rows.map((row) => ({ key: row.id, cells: laneCells(row) })),
        className: "lanes-table",
      }),
      laneDetails(rows),
    );
  for (const text of truncationNotes(config).filter((n) => /agents/.test(n)))
    nodes.push(el("p", text, "text-warning"));
  const total = `${rows.length}${config.lanesTruncated ? "+" : ""}`;
  const enabled = rows.filter((row) => row.enabled).length;
  return panel(
    "setup-lanes-heading",
    "Agents",
    nodes,
    el("span", rows.length ? `${enabled} of ${total} enabled` : "", "count"),
  );
}

function budgetsPanel(config) {
  const budgets = config.budgets;
  const rows = budgetRows(budgets);
  const supervisor = store.data?.headless?.state;
  // Both columns only where they can differ; otherwise the note says it once.
  const compare =
    rows.some((row) => row.loaded !== null) &&
    !rows.every((row) => row.differs === false);
  const nodes = [
    dataTable({
      label: "Budgets: installed and loaded",
      className: "budgets-table",
      columns: compare
        ? [
            "Setting",
            "Installed",
            loadedLast(supervisor)
              ? "Supervisor last loaded"
              : "Running supervisor",
            "Comparison",
          ]
        : ["Setting", "Installed"],
      rows: rows.map((row) => ({
        key: row.label,
        cells: [
          row.label,
          row.configured,
          ...(compare
            ? [
                row.loaded,
                row.differs === null
                  ? el("span", "Cannot compare", "is-unknown")
                  : row.differs
                    ? badge("Differs", "warning")
                    : el("span", "Same", "is-unknown"),
              ]
            : []),
        ],
      })),
    }),
  ];
  const note = reloadNote(budgets, supervisor);
  if (note)
    nodes.push(
      el(
        "p",
        note,
        budgets.reloadPending === true && !supervisorIdle(supervisor)
          ? "text-warning budgets-note"
          : "note",
      ),
    );
  if (compare)
    nodes.push(
      el(
        "p",
        "Limits in the agents table are the installed ones. The supervisor does not record what it loaded per agent.",
        "note",
      ),
    );
  return panel("setup-budgets-heading", "Limits", nodes);
}

function digestPanel(config) {
  const facts = digestFacts(config, store.data?.headless?.state);
  const roles = config.roles;
  let digestCell = null;
  if (facts.short) {
    digestCell = el("span", undefined, "digest-line");
    digestCell.append(
      el("code", facts.short, "mono"),
      copyButton(facts.digest, {
        key: "digest",
        what: "full configuration digest",
      }),
    );
  }
  const same = config.digestsMatch === true;
  const nodes = [
    fields([
      ...(roles
        ? [
            ["Coordinator", roles.coordinator],
            [
              "Reviewers",
              roles.reviewers?.length ? roles.reviewers.join(", ") : null,
              "None",
            ],
          ]
        : []),
      ["Digest", digestCell, "Not available"],
      ...(same
        ? []
        : [
            [
              "Loaded digest",
              facts.loadedShort ? el("code", facts.loadedShort, "mono") : null,
              "Not recorded",
            ],
          ]),
      ["Comparison", facts.match],
    ]),
  ];
  const hint = rolesNote(roles);
  if (hint) nodes.push(el("p", hint, "text-warning"));
  const about = el("details", undefined, "info");
  about.dataset.key = "info-setup-digest";
  about.append(
    el("summary", "What the digest is"),
    el(
      "p",
      "It fingerprints the scheduling fields of the installed configuration. It is not a secret and not a signature.",
    ),
  );
  nodes.push(about);
  return panel("setup-digest-heading", "Fingerprint and roles", nodes);
}

function noticesPanel(config) {
  const list = el("ul", undefined, "setup-notices");
  for (const text of [
    config.credentials === "not-probed"
      ? "Credentials are not probed. This page cannot tell whether a harness is signed in or has an API key; the first run will show that."
      : "Credential checks are not reported.",
    config.binariesExecuted === false
      ? "Binaries are never executed. Checks look only at the file system (existence, type, permissions and who can write to the path), so “found” does not prove the program works."
      : "Whether binaries were executed is not reported.",
  ])
    list.append(el("li", text));
  return panel("setup-notices-heading", "What this page does not check", [
    list,
  ]);
}

export function renderSetup() {
  const host = $("setup-body");
  const { status, data, error, loadedAt } = configResource.state;
  if (!data) {
    host.replaceChildren(
      status === "error"
        ? errorPanel("the configuration", error, retry)
        : loadingNote("Reading the installed configuration…"),
    );
    return;
  }
  const nodes = [];
  if (status === "error") nodes.push(staleNote(error, loadedAt, retry));
  const main = el("div", undefined, "setup-column");
  main.append(
    ...[statusPanel(data), problemsPanel(data), commandsPanel(data)].filter(
      Boolean,
    ),
  );
  const top = el("div", undefined, "setup-top");
  top.append(main);
  if (data.installed) {
    const side = el("div", undefined, "setup-column");
    side.append(budgetsPanel(data), digestPanel(data));
    top.append(side);
  }
  nodes.push(top, lanesPanel(data), noticesPanel(data));
  if (loadedAt) {
    const stamp = el("p", "Read ", "note");
    stamp.append(timeEl(loadedAt));
    nodes.push(stamp);
  }
  host.replaceChildren(...nodes);
}

export function openSetup() {
  // A view opening always starts a read that begins after it opens; a request
  // already in flight may have started before (see resource.load).
  configResource.load({ force: true });
}
