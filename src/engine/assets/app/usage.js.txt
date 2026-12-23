// Usage & cost (#/usage), from /api/usage. Figures are retained counters and
// observations, never billing totals, and anything the retained history does
// not cover is shown as Not recorded (dashed), never as zero. The page reads
// top down: the totals with what each one covers, the last 24 hours as inline
// SVG (with a data table as the accessible alternative), then agents, runs and
// costs in one table each, so that they can be compared down a column.

import { usageResource } from "./aux.js";
import { badge } from "./badges.js";
import { el, emptyState, link } from "./dom.js";
import { fillSelect } from "./filters.js";
import { formatCount } from "./format.js";
import { hrefFor } from "./route.js";
import { $, hooks, store } from "./store.js";
import { dataTable } from "./tables.js";
import { date, timeEl } from "./time.js";
import {
  capsNotice,
  chartLabel,
  chartModel,
  costCoverage,
  costCsv,
  costFacts,
  costFileName,
  costNotes,
  costText,
  coverageNotes,
  durationRows,
  harnessName,
  highestCost,
  laneMeter,
  modelName,
  retiredCostNote,
  seriesRows,
  tokenCoverage,
  tokenFacts,
  totalCoverage,
  totalsNote,
} from "./usage-core.js";
import {
  errorPanel,
  loadingNote,
  noteList,
  panel,
  staleNote,
} from "./view-parts.js";

const retry = () => usageResource.load({ force: true });
const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attributes = {}, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}
const unknownValue = (text = "Not recorded") => el("span", text, "is-unknown");

// A column with a 4px rounded end and a square base (marks spec).
function barPath(bar, baseline) {
  const { x, y, width, height } = bar;
  const r = Math.min(4, width / 2, height);
  return `M${x} ${baseline}V${y + r}a${r} ${r} 0 0 1 ${r} ${-r}h${width - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}V${baseline}Z`;
}

const levelText = {
  ok: ["Within cap", "success"],
  near: ["Near cap", "warning"],
  full: ["At cap", "danger"],
  over: ["Over cap", "danger"],
  unknown: ["Unknown", "unknown"],
};

const capSource = { lane: "own cap", default: "default cap" };

/** The chart is drawn at the width it is shown at, in steps. */
const chartWidth = () => {
  const space = document.querySelector(".chart-frame")?.clientWidth || 720;
  return Math.min(860, Math.max(280, Math.floor(space / 20) * 20));
};

function chartElement(series, bucketStarts, title) {
  const model = chartModel(series, bucketStarts, { width: chartWidth() });
  const root = svg("svg", {
    class: "chart",
    viewBox: `0 0 ${model.width} ${model.height}`,
    role: "img",
    "aria-label": chartLabel(model, title),
    preserveAspectRatio: "xMinYMid meet",
  });
  for (const tick of model.ticks) {
    root.append(
      svg("line", {
        class: "chart-grid",
        x1: model.left,
        x2: model.left + model.plotW,
        y1: tick.y,
        y2: tick.y,
      }),
      svg(
        "text",
        {
          class: "chart-axis",
          x: model.left - 6,
          y: tick.y + 4,
          "text-anchor": "end",
        },
        formatCount(tick.value),
      ),
    );
  }
  for (const bar of model.bars) {
    // The whole slot answers to the pointer, not only a thin or missing bar.
    const slot = svg("g", { class: "chart-slot" });
    const runs = `${bar.value} ${bar.value === 1 ? "run" : "runs"}`;
    slot.append(
      svg(
        "title",
        {},
        `${bar.label || "this hour"}: ${bar.known ? runs : "not recorded"}`,
      ),
      svg("rect", {
        class: "chart-hit",
        x: bar.slotX,
        y: model.top,
        width: bar.slotWidth,
        height: model.plotH,
      }),
    );
    root.append(slot);
    if (!bar.known)
      slot.append(
        svg("rect", {
          class: "chart-unknown",
          x: bar.x,
          y: model.top,
          width: bar.width,
          height: model.plotH,
        }),
      );
    else if (bar.value > 0)
      slot.append(
        svg("path", { class: "chart-bar", d: barPath(bar, model.baseline) }),
      );
    // A measured zero is a short tick on the baseline, distinct from the dashed unknown.
    else
      slot.append(
        svg("rect", {
          class: "chart-zero",
          x: bar.x,
          y: model.baseline - 2,
          width: bar.width,
          height: 2,
        }),
      );
    if (bar.index % model.labelEvery === 0)
      root.append(
        svg(
          "text",
          {
            class: "chart-axis",
            x: bar.x + bar.width / 2,
            y: model.height - 8,
            "text-anchor": "middle",
          },
          bar.label,
        ),
      );
  }
  if (model.peak)
    root.append(
      svg(
        "text",
        {
          class: "chart-value",
          x: model.peak.x + model.peak.width / 2,
          y: model.peak.y - 5,
          "text-anchor": "middle",
        },
        String(model.peak.value),
      ),
    );
  root.append(
    svg("line", {
      class: "chart-base",
      x1: model.left,
      x2: model.left + model.plotW,
      y1: model.baseline,
      y2: model.baseline,
    }),
  );
  return root;
}

let drawChart = null;
function chartPanel(data, laneId) {
  const lane = laneId
    ? (data.lanes ?? []).find((candidate) => candidate.lane === laneId)
    : null;
  const series = (lane ? lane.series : data.total?.series) ?? [];
  const scope = lane ? `agent ${lane.lane}` : "all agents";
  const title = `Runs started per hour, ${scope}`;
  const nodes = [];
  if (laneId && !lane)
    nodes.push(
      el(
        "p",
        `No usage record exists for an agent named “${laneId}”. Showing all agents.`,
        "text-warning",
      ),
    );
  if (data.coverage?.counters?.state === "missing") {
    nodes.push(
      emptyState(
        "No runs yet.",
        "Runs per hour appear here once the supervisor starts an agent.",
      ),
    );
    return panel("usage-chart-heading", title, nodes);
  }
  const model = chartModel(series, data.window?.bucketStarts);
  const frame = el("div", undefined, "chart-frame");
  // Drawn once the frame is on the page and has a width.
  drawChart = () =>
    frame.replaceChildren(
      chartElement(series, data.window?.bucketStarts, title),
    );
  nodes.push(frame);
  if (model.unknown > 0) {
    const legend = el("p", undefined, "chart-legend");
    legend.append(
      el("span", undefined, "legend-swatch is-unknown-swatch"),
      el(
        "span",
        model.allUnknown
          ? "Dashed: not recorded. No retained run history covers these hours yet, so nothing is known, not even zero."
          : "Dashed: not recorded. Retained run history does not cover these hours; they are not zero.",
      ),
      ...(data.coverage?.series?.retainedRuns
        ? [
            el(
              "span",
              "An hour is counted only when the history covers all of it, so the first runs of a new project appear from the next full hour.",
            ),
          ]
        : []),
    );
    nodes.push(legend);
  }
  const rows = seriesRows(series, data.window?.bucketStarts);
  const table = el("details", undefined, "disclosure");
  table.dataset.key = "usage-chart-table";
  table.append(
    el("summary", "Show the same data as a table"),
    dataTable({
      label: `${title}, as a table`,
      columns: ["Hour starting", "Runs started"],
      numeric: ["Runs started"],
      rows: rows.map((row) => ({
        key: row.start ?? "",
        cells: [
          row.start ? timeEl(row.start) : null,
          row.value === null ? null : String(row.value),
        ],
      })),
    }),
  );
  nodes.push(table);
  return panel(
    "usage-chart-heading",
    title,
    nodes,
    el("span", "last 24 hours, local time", "count"),
  );
}

const amountCell = (tally) =>
  tally.costUsd === null ? unknownValue(costText(tally)) : costText(tally);
const tallyCells = (tally) => [amountCell(tally), costCoverage(tally)];

function downloadCosts(data, status) {
  const url = URL.createObjectURL(
    new Blob([costCsv(data.costs)], { type: "text/csv;charset=utf-8" }),
  );
  const anchor = el("a");
  anchor.href = url;
  anchor.download = costFileName(data.generatedAt);
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status.textContent = `Downloaded ${anchor.download}`;
}

function costPanel(data) {
  const costs = data.costs;
  const title = "Reported cost, all agents";
  const id = "usage-cost-heading";
  if (!costs)
    return panel(id, title, [
      el(
        "p",
        data.coverage?.counters?.state === "unavailable"
          ? "The supervisor state could not be read, so the cost is unknown."
          : "Not counted yet. Crewplane adds up what each run reports from the next time the supervisor starts.",
        "note",
      ),
    ]);
  const facts = fields([
    [
      "Total",
      costs.total.costUsd === null ? null : costText(costs.total),
      costText(costs.total),
    ],
    [
      "Coverage",
      costs.total.runs ? costCoverage(costs.total) : null,
      "No run has ended yet",
    ],
    ["Counted since", date(costs.since)],
  ]);
  if (!costs.total.runs) return panel(id, title, [facts]);
  const status = el("span", undefined, "note");
  status.setAttribute("role", "status");
  const button = el("button", "Download CSV", "text-button");
  button.type = "button";
  button.id = "usage-cost-csv";
  button.addEventListener("click", () => downloadCosts(data, status));
  const actions = el("div", undefined, "usage-cost-actions");
  actions.append(button, status);
  const byAgent = el("div", undefined, "usage-cost-table");
  byAgent.append(
    el("h3", "By agent"),
    dataTable({
      label: "Reported cost by agent",
      columns: ["Agent", "Reported cost", "Coverage"],
      numeric: ["Reported cost"],
      rows: costs.agents.map((agent) => ({
        key: agent.lane ?? "",
        cells: [
          agent.lane
            ? link(hrefFor("agents", { agent: agent.lane }), agent.lane)
            : "Other agents",
          ...tallyCells(agent),
        ],
      })),
    }),
  );
  const byModel = el("div", undefined, "usage-cost-table");
  byModel.append(
    el("h3", "By model"),
    dataTable({
      label: "Reported cost by model",
      columns: ["Model", "Tool", "Reported cost", "Coverage"],
      numeric: ["Reported cost"],
      rows: costs.models.map((row, index) => {
        const name = el("span");
        name.append(
          el("span", modelName(row), row.model ? "mono" : "is-unknown"),
        );
        if (row.modelSource === "configured")
          name.append(el("span", " (configured)", "note"));
        return {
          key: String(index),
          cells: [
            name,
            harnessName(row.harness) ?? "Several",
            ...tallyCells(row),
          ],
        };
      }),
    }),
    el(
      "p",
      "A run that used several models counts as a run of each. “Configured” means the tool did not say which model it used.",
      "note",
    ),
  );
  const tables = el("div", undefined, "usage-cost-tables");
  tables.append(byAgent, byModel);
  return panel(id, title, [
    facts,
    noteList(costNotes(costs)),
    tables,
    actions,
  ]);
}

/** A value with a quieter line below it. */
function twoLines(value, below) {
  const cell = el("div", undefined, "usage-cell");
  cell.append(value instanceof Node ? value : el("span", value));
  if (below instanceof Node) cell.append(below);
  else if (below) cell.append(el("span", below, "inline-note"));
  return cell;
}
const agentLink = (lane) =>
  link(hrefFor("agents", { agent: lane }), lane, "agent-name");
const taskLink = (task) =>
  task
    ? link(hrefFor("tasks", { task }), task, "mono")
    : el("span", "Coordination", "is-unknown");

function meterCell(lane, meter) {
  if (!meter.meter)
    return el("span", meter.text, meter.used === null ? "is-unknown" : "");
  const cell = el("div", undefined, "meter-line");
  const node = document.createElement("meter");
  node.className = `meter meter-${meter.level}`;
  node.min = meter.meter.min;
  node.max = meter.meter.max;
  node.low = meter.meter.low;
  node.high = meter.meter.high;
  node.optimum = meter.meter.optimum;
  node.value = meter.meter.value;
  node.setAttribute("aria-label", `Runs this hour for ${lane.lane}`);
  node.setAttribute("aria-valuetext", meter.text);
  node.textContent = `${meter.used} of ${meter.cap}`;
  cell.append(
    el(
      "span",
      `${formatCount(meter.used)} of ${formatCount(meter.cap)}`,
      "meter-text",
    ),
    node,
  );
  return cell;
}

function agentRow(lane) {
  const meter = laneMeter(lane);
  const tokens = tokenFacts(lane.tokens);
  const cost = costFacts(lane.cost);
  const [text, tone] = levelText[meter.level];
  const left =
    meter.remaining === null ? null : `${formatCount(meter.remaining)} left`;
  return {
    key: lane.lane,
    className: "lane-usage",
    cells: [
      twoLines(
        agentLink(lane.lane),
        lane.enabled === false ? "Disabled" : undefined,
      ),
      meterCell(lane, meter),
      twoLines(
        badge(text, tone),
        [left, capSource[lane.runs?.capSource]].filter(Boolean).join(", "),
      ),
      tokens.input.value,
      tokens.output.value,
      tokenCoverage(lane.tokens),
      cost.anyOverCap === true
        ? twoLines(cost.maxObserved, badge("Over cap", "danger"))
        : cost.maxObserved,
      cost.cap ?? unknownValue("No cap"),
    ],
  };
}
function agentsPanel(lanes) {
  const nodes = [
    dataTable({
      label: "Usage by agent",
      className: "usage-table",
      columns: [
        "Agent",
        "Runs this hour",
        "Hourly cap",
        "Input tokens",
        "Output tokens",
        "Reported by",
        "Highest run cost",
        "Run cost cap",
      ],
      numeric: [
        "Input tokens",
        "Output tokens",
        "Highest run cost",
        "Run cost cap",
      ],
      rows: lanes.map(agentRow),
    }),
    el(
      "p",
      "Tokens are reported counters, not billing totals. A cost is one run's figure as its harness reported it, not an invoice; not every harness reports one.",
      "note",
    ),
  ];
  for (const lane of lanes) {
    const retired = retiredCostNote(lane.cost);
    if (retired) nodes.push(el("p", `${lane.lane}: ${retired}`, "note"));
  }
  return panel("usage-agents-heading", "By agent", nodes);
}

const newestFirst = (key) => (a, b) =>
  String(b[key] ?? "").localeCompare(String(a[key] ?? ""));
function runsPanel(lanes) {
  const rows = lanes
    .flatMap((lane) =>
      durationRows(lane).map((row) => ({
        ...row,
        lane: lane.lane,
        limit: lane.durations?.maxRunMinutes,
      })),
    )
    .sort(newestFirst("finishedAt"));
  const without = lanes
    .filter((lane) => !durationRows(lane).length)
    .map((lane) => lane.lane);
  const nodes = [];
  if (rows.length)
    nodes.push(
      dataTable({
        label: "Recent run durations",
        className: "usage-table",
        columns: [
          "Agent",
          "Task",
          "Finished",
          "Duration",
          "Run limit",
          "Against the limit",
        ],
        numeric: ["Duration", "Run limit"],
        rows: rows.map((row, index) => ({
          key: String(index),
          cells: [
            row.lane,
            taskLink(row.task),
            row.finishedAt ? timeEl(row.finishedAt) : null,
            row.duration,
            row.limit ? `${formatCount(row.limit)} min` : null,
            row.overLimit === null
              ? unknownValue("No limit known")
              : row.overLimit
                ? badge("Over the limit", "danger")
                : badge("Within the limit", "success"),
          ],
        })),
      }),
    );
  if (without.length)
    nodes.push(
      el("p", `No finished run is retained for ${without.join(", ")}.`, "note"),
    );
  return panel("usage-runs-heading", "Recent run durations", nodes);
}

function costsPanel(lanes, total) {
  const rows = lanes
    .flatMap((lane) => {
      const facts = costFacts(lane.cost);
      return facts.rows.map((row) => ({
        ...row,
        lane: lane.lane,
        cap: facts.cap,
      }));
    })
    .sort(newestFirst("at"));
  const nodes = rows.length
    ? [
        dataTable({
          label: "Recent reported costs",
          className: "usage-table",
          columns: [
            "Agent",
            "Task",
            "When",
            "Reported cost",
            "Cap",
            "Against the cap",
          ],
          numeric: ["Reported cost", "Cap"],
          rows: rows.map((row, index) => ({
            key: String(index),
            cells: [
              row.lane,
              taskLink(row.task),
              row.at ? timeEl(row.at) : null,
              row.cost,
              row.cap ?? unknownValue("No cap"),
              row.overCap === null
                ? unknownValue("Not compared")
                : row.overCap
                  ? badge("Over cap", "danger")
                  : badge("Within cap", "success"),
            ],
          })),
        }),
      ]
    : [
        el(
          "p",
          `No cost was reported by the latest runs.${total?.reportedRuns ? " Earlier runs did report one; see the total above." : " Not every tool reports one."}`,
          "note",
        ),
      ];
  return panel("usage-costs-heading", "Recent reported costs", nodes);
}

/** One line of the totals: what it is, the figure, and what it covers. */
function ledger(rows) {
  const list = el("dl", undefined, "usage-ledger");
  for (const [label, value, covers, unknownText] of rows) {
    const line = el("div");
    line.append(
      el("dt", label),
      value === null || value === undefined
        ? el("dd", unknownText ?? "Not recorded", "is-unknown")
        : el("dd", value),
      el("dd", covers ?? "", "inline-note"),
    );
    list.append(line);
  }
  return list;
}
function summaryPanel(data) {
  const total = data.total ?? {};
  const top = highestCost(data.lanes);
  return panel("usage-summary-heading", "Recorded so far", [
    ledger([
      [
        "Runs in the last hour",
        formatCount(total.runsLastHour),
        "all agents",
        data.coverage?.counters?.state === "missing"
          ? "None yet: the supervisor has not run"
          : "Not recorded (supervisor state unreadable)",
      ],
      [
        "Input tokens",
        formatCount(total.tokens?.input),
        totalCoverage(data.lanes, "input"),
      ],
      [
        "Output tokens",
        formatCount(total.tokens?.output),
        totalCoverage(data.lanes, "output"),
      ],
      [
        "Highest cost of one run",
        top?.cost,
        top ? `reported for ${top.lane}` : "no harness reported one",
      ],
    ]),
    el("p", totalsNote(data.coverage?.counters), "note"),
    noteList(capsNotice(data.caps, store.data?.headless?.state)),
    ...(data.caps?.configMissing
      ? [link(hrefFor("setup"), "Set up a configuration")]
      : []),
    coveragePanel(data),
  ]);
}

function coveragePanel(data) {
  const details = el("details", undefined, "info");
  details.dataset.key = "info-usage-coverage";
  const list = el("dl", undefined, "coverage-list");
  for (const note of coverageNotes(
    data.coverage,
    data.window?.bucketStarts?.length ?? 24,
  ))
    list.append(el("dt", note.title), el("dd", note.text));
  details.append(el("summary", "How complete is this data?"), list);
  return details;
}

export function renderUsage() {
  const host = $("usage-body");
  const { status, data, error, loadedAt } = usageResource.state;
  if (!data) {
    host.replaceChildren(
      status === "error"
        ? errorPanel("usage", error, retry)
        : loadingNote("Reading usage…"),
    );
    return;
  }
  fillSelect(
    $("usage-lane"),
    "All agents",
    (data.lanes ?? []).map((lane) => lane.lane),
  );
  const laneId = store.route.params.lane ?? "";
  if ($("usage-lane").value !== laneId) $("usage-lane").value = laneId;
  const nodes = [];
  if (status === "error") nodes.push(staleNote(error, loadedAt, retry));
  drawChart = null;
  const top = el("div", undefined, "usage-top");
  top.append(summaryPanel(data), chartPanel(data, laneId));
  nodes.push(top, costPanel(data));
  const lanes = data.lanes ?? [];
  if (!lanes.length)
    nodes.push(
      emptyState(
        "No agents have usage yet.",
        "Agents appear once they are configured or have run.",
      ),
    );
  else {
    const shown = lanes.filter((lane) => !laneId || lane.lane === laneId);
    if (shown.length)
      nodes.push(
        agentsPanel(shown),
        runsPanel(shown),
        costsPanel(shown, data.costs?.total),
      );
  }
  const stamp = el("p", `Generated ${date(data.generatedAt)}.`, "note");
  nodes.push(stamp);
  host.replaceChildren(...nodes);
  drawChart?.();
}

let watchedWidth = null;
/** Redraws the chart when the space for it changes (rotation, window size). */
function watchWidth() {
  if (watchedWidth !== null) return;
  watchedWidth = chartWidth();
  new ResizeObserver(() => {
    const width = chartWidth();
    if (store.route.view !== "usage" || width === watchedWidth) return;
    watchedWidth = width;
    hooks.render();
  }).observe($("usage-body"));
}
export function openUsage() {
  watchWidth();
  usageResource.load({ force: true });
}
