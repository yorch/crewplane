import { expect, it } from "vitest";
import type { RecordState, State } from "../contracts.ts";
import { abandonRun, validState } from "./control-policy.ts";
import {
  claudeCostScope,
  costTotals,
  countRun,
  maxCostLanes,
  maxCostModels,
  openSessionCost,
  settleRunCost,
  startCosts,
} from "./cost-totals.ts";
import { usageView } from "./dashboard/usage-view.ts";
import { consumeEvent, type Harness, type HarnessStream } from "./harness.ts";
import { compactHistory, emptyState } from "./supervisor/state.ts";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cumulative = "2.1.319";
const perRun = "2.1.276";

const record = (lane: string, extra: Partial<RecordState> = {}) =>
  ({
    key: `${lane}:T1`,
    lane,
    task: "T1",
    cwd: "/synthetic",
    harness: "claude",
    status: "idle",
    reason: "",
    seen: [],
    runs: [],
    noProgress: 0,
    inputTokens: 0,
    outputTokens: 0,
    ...extra,
  }) as RecordState;
const started = () => {
  const state = emptyState();
  startCosts(state, new Date("2026-12-01T10:00:00Z"));
  return state;
};

let sequence = 0;
interface Report {
  /** What `total_cost_usd` (Claude) or each step's `cost` (OpenCode) says. */
  says?: number[];
  version?: string | null;
  usage?: Record<string, number>;
  clean?: boolean;
  configured?: string | null;
}
/** One run as the supervisor handles it, from its start to its outcome. */
function run(state: State, r: RecordState, report: Report = {}) {
  const harness = (r.harness ?? "codex") as Harness;
  state.records[r.key] = r;
  openSessionCost(r);
  r.runId = `run-${++sequence}`;
  const session =
    r.sessionId ??
    (harness === "opencode"
      ? `ses_${String(sequence).padStart(26, "0")}`
      : uuid(sequence));
  const stream: HarnessStream = {
    inputTokens: 0,
    outputTokens: 0,
    settled: false,
    invalid: false,
  };
  if (harness === "claude") {
    consumeEvent("claude", stream, {
      type: "system",
      subtype: "init",
      session_id: session,
      model: "claude-opus-5-5",
      ...(report.version === null
        ? {}
        : { claude_code_version: report.version ?? cumulative }),
    });
    for (const cost of report.says ?? [])
      consumeEvent("claude", stream, {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: session,
        total_cost_usd: cost,
        ...(report.usage
          ? {
              modelUsage: Object.fromEntries(
                Object.entries(report.usage).map(([m, costUSD]) => [
                  m,
                  { costUSD },
                ]),
              ),
            }
          : {}),
      });
  } else if (harness === "opencode")
    for (const cost of report.says ?? [])
      consumeEvent("opencode", stream, {
        type: "step_finish",
        sessionID: session,
        part: { reason: "tool-calls", cost },
      });
  r.sessionId = session;
  const cost = settleRunCost(r, stream, harness, report.clean !== false);
  countRun(state, r, cost, {
    observed: stream.observedModel,
    configured: report.configured ?? null,
  });
  return cost;
}
const costs = (state: State) => {
  const view = usageView(state, null, null).costs;
  if (!view) throw new Error("No totals");
  return view;
};
const total = (state: State) => costs(state).total;

it("knows from which Claude Code version a resumed run reports its session's cost", () => {
  for (const [version, scope] of [
    ["2.1.276", "run"],
    ["2.0.999", "run"],
    ["1.9.400", "run"],
    ["2.1.277", "session"],
    ["2.1.319", "session"],
    ["2.2.0", "session"],
    ["3.0.0", "session"],
    ["", "unknown"],
    ["latest", "unknown"],
    [undefined, "unknown"],
  ] as const)
    expect([version, claudeCostScope(version)]).toEqual([version, scope]);
});

// Seven coordinator runs that cost 1.55 and two builder runs that cost 1.05:
// 2.60 spent. The latest runs alone (0.30 and 0.87) show only 1.17.
const coordinator = [0.2, 0.25, 0.1, 0.35, 0.15, 0.2, 0.3];
const builder = [0.18, 0.87];
it.each([
  // Each figure is the run's own.
  [perRun, coordinator, builder],
  // Each figure is the session's so far.
  [cumulative, [0.2, 0.45, 0.55, 0.9, 1.05, 1.25, 1.55], [0.18, 1.05]],
])("adds up 2.60 for resumed sessions of Claude Code %s", (version, a, b) => {
  const state = started();
  const lead = record("coordinator");
  const build = record("builder");
  for (const says of a) run(state, lead, { says: [says], version });
  for (const says of b) run(state, build, { says: [says], version });
  expect(total(state)).toEqual({
    runs: 9,
    reportedRuns: 9,
    partialRuns: 0,
    costUsd: 2.6,
  });
  expect(costs(state).agents.map((x) => [x.lane, x.costUsd])).toEqual([
    ["builder", 1.05],
    ["coordinator", 1.55],
  ]);
  expect(validState(state)).toBe(true);
});

it("counts a resumed run whose version is unknown only as far as it is certainly new", () => {
  const state = started();
  const r = record("builder");
  // A new session: the figure can only be its own.
  run(state, r, { says: [0.5], version: null });
  expect(total(state)).toMatchObject({ partialRuns: 0, costUsd: 0.5 });
  run(state, r, { says: [0.3], version: null });
  expect(total(state)).toMatchObject({ partialRuns: 1, costUsd: 0.5 });
  run(state, r, { says: [0.7], version: null });
  // 0.70 if these were session costs, 1.50 if each was a run's own.
  expect(total(state)).toEqual({
    runs: 3,
    reportedRuns: 3,
    partialRuns: 2,
    costUsd: 0.7,
  });
});

it("does not count a session's cost from before the totals", () => {
  const state = started();
  // The record of an earlier version: its latest run cost 0.40.
  const known = record("a", {
    sessionId: uuid(900),
    costKnown: true,
    reportedCostUsd: 0.4,
  });
  expect(run(state, known, { says: [0.65] })).toMatchObject({
    microUsd: 250000,
    partial: true,
  });
  // Nothing is known of this one: 3.00 may be almost all from before.
  const silent = record("b", { sessionId: uuid(901) });
  expect(run(state, silent, { says: [3] })).toMatchObject({
    microUsd: 0,
    partial: true,
  });
  expect(costs(state).agents[1]).toMatchObject({
    lane: "b",
    reportedRuns: 1,
    costUsd: null,
  });
  // From here on the session's cost is known.
  expect(run(state, silent, { says: [3.2] })).toMatchObject({
    microUsd: 200000,
    partial: false,
  });
  expect(total(state).costUsd).toBe(0.45);
});

it("takes the last of several results, and none of a crashed session's zeroes", () => {
  const state = started();
  const r = record("builder");
  run(state, r, { says: [0.1, 0.4, 0.4, 0] });
  expect(total(state)).toMatchObject({ reportedRuns: 1, costUsd: 0.4 });
  run(state, r, { says: [0] });
  run(state, r, {});
  expect(total(state)).toMatchObject({
    runs: 3,
    reportedRuns: 1,
    costUsd: 0.4,
  });
  run(state, r, { says: [0.55] });
  expect(total(state)).toMatchObject({ partialRuns: 0, costUsd: 0.55 });
});

it("keeps the cost of a cancelled run, and never counts it twice when its session was not saved", () => {
  const state = started();
  const r = record("builder");
  run(state, r, { says: [0.3] });
  run(state, r, { says: [0.5], clean: false });
  expect(total(state)).toMatchObject({ partialRuns: 0, costUsd: 0.5 });
  // Restored from 0.30 (0.50 was never saved): this run really cost 0.10.
  run(state, r, { says: [0.4] });
  expect(total(state)).toMatchObject({ partialRuns: 1, costUsd: 0.5 });
  // Restored from 0.40, cost 0.35: 0.25 of it is above everything counted.
  run(state, r, { says: [0.75] });
  expect(total(state)).toMatchObject({ partialRuns: 2, costUsd: 0.75 });
  run(state, r, { says: [0.8] });
  expect(total(state)).toEqual({
    runs: 5,
    reportedRuns: 5,
    partialRuns: 2,
    costUsd: 0.8,
  });
});

it("starts from zero in a new session", () => {
  const state = started();
  const r = record("builder");
  run(state, r, { says: [2] });
  delete r.sessionId;
  run(state, r, { says: [0.25] });
  run(state, r, { says: [0.35] });
  expect(total(state)).toMatchObject({ partialRuns: 0, costUsd: 2.35 });
});

it("adds OpenCode's steps, resumed or not, and reads a zero as no price", () => {
  const state = started();
  const r = record("builder", { harness: "opencode" });
  run(state, r, { says: [0.1, 0.2], configured: "fixture/model" });
  run(state, r, { says: [0.05], configured: "fixture/model" });
  run(state, r, { says: [0, 0], configured: "fixture/model" });
  expect(costs(state).models).toEqual([
    {
      harness: "opencode",
      model: "fixture/model",
      modelSource: "configured",
      runs: 3,
      reportedRuns: 2,
      partialRuns: 0,
      costUsd: 0.35,
    },
  ]);
});

it("reads Codex as not reported, never as zero", () => {
  const state = started();
  run(state, record("builder", { harness: "codex" }), { configured: "gpt-x" });
  run(state, record("worker", { harness: "codex" }));
  expect(total(state)).toEqual({
    runs: 2,
    reportedRuns: 0,
    partialRuns: 0,
    costUsd: null,
  });
  expect(costs(state).models.map((m) => [m.model, m.modelSource])).toEqual([
    ["gpt-x", "configured"],
    [null, "unknown"],
  ]);
});

it("splits a run over the models it used, also in a resumed session", () => {
  const state = started();
  const r = record("builder");
  run(state, r, {
    says: [0.5],
    usage: { "claude-opus-5-5": 0.4, "claude-haiku-4-5": 0.1 },
  });
  run(state, r, {
    says: [0.9],
    usage: { "claude-opus-5-5": 0.75, "claude-haiku-4-5": 0.15 },
  });
  // This run did not use the small model.
  run(state, r, {
    says: [1],
    usage: { "claude-opus-5-5": 0.85, "claude-haiku-4-5": 0.15 },
  });
  // A breakdown that does not add up to the run is not used.
  run(state, r, {
    says: [1.5],
    usage: { "claude-opus-5-5": 0.9, "claude-haiku-4-5": 0.2 },
  });
  expect(
    costs(state).models.map((m) => [m.model, m.modelSource, m.runs, m.costUsd]),
  ).toEqual([
    ["claude-opus-5-5", "observed", 3, 0.85],
    [null, "several", 1, 0.5],
    ["claude-haiku-4-5", "observed", 2, 0.15],
  ]);
  expect(total(state)).toMatchObject({ runs: 4, costUsd: 1.5 });
});

it("adds a tenth of a cent ten thousand times without drift", () => {
  const state = started();
  const r = record("builder", { harness: "opencode" });
  for (let i = 0; i < 10000; i++) run(state, r, { says: [0.001] });
  expect(total(state).costUsd).toBe(10);
});

it("counts a run once however often it is settled, and one that ended unseen as unreported", () => {
  const state = started();
  const r = record("builder");
  const cost = run(state, r, { says: [0.5] });
  countRun(state, r, cost);
  abandonRun(state, r, "Synthetic");
  expect(total(state)).toMatchObject({ runs: 1, costUsd: 0.5 });
  r.runId = "run-lost";
  abandonRun(state, r, "Synthetic");
  abandonRun(state, r, "Synthetic");
  expect(total(state)).toMatchObject({
    runs: 2,
    reportedRuns: 1,
    costUsd: 0.5,
  });
});

it("keeps the totals when records are retired", () => {
  const state = started();
  for (let i = 0; i < 130; i++)
    run(
      state,
      record("builder", {
        key: `builder:T${i}`,
        task: `T${i}`,
        finishedAt: new Date(Date.UTC(2026, 11, 2, 0, i)).toISOString(),
      }),
      { says: [0.02] },
    );
  compactHistory(state, new Set());
  expect(Object.keys(state.records)).toHaveLength(100);
  expect(total(state)).toMatchObject({ runs: 130, costUsd: 2.6 });
});

it("bounds agents and models and keeps the rest in the sums", () => {
  const state = started();
  const many = maxCostModels + 5;
  for (let i = 0; i < many; i++)
    run(state, record("builder", { harness: "opencode" }), {
      says: [0.01],
      configured: `fixture/m${i}`,
    });
  const models = costs(state).agents[0]?.models ?? [];
  expect(models).toHaveLength(13);
  expect(models.at(-1)).toMatchObject({
    harness: null,
    model: null,
    modelSource: "other",
    runs: 5,
    costUsd: 0.05,
  });
  for (let i = 0; i < maxCostLanes + 9; i++)
    run(state, record(`lane${i}`), { says: [0.5] });
  // 63 more agents fit; 10 share one row.
  expect(costs(state).agents).toHaveLength(65);
  expect(costs(state).agents.at(-1)).toMatchObject({
    lane: null,
    runs: 10,
    costUsd: 5,
  });
  expect(total(state)).toMatchObject({ runs: 17 + 73, costUsd: 36.67 });
  expect(costTotals(state)).not.toBeNull();
});

it("shows no totals for an old state and starts damaged ones again", () => {
  const old = emptyState();
  expect(validState(old)).toBe(true);
  expect(usageView(old, null, null).costs).toBeNull();
  // Without totals, nothing is counted.
  run(old, record("builder"), { says: [1] });
  expect(old.costs).toBeUndefined();
  for (const damaged of [
    [],
    { since: "yesterday", lanes: {} },
    { since: "2026-12-01T10:00:00Z", lanes: { a: { runs: -1 } } },
    { since: "2026-12-01T10:00:00Z", lanes: null },
  ]) {
    const state = { ...emptyState(), costs: damaged as never };
    expect(validState(state)).toBe(true);
    expect(usageView(state, null, null).costs).toBeNull();
    startCosts(state, new Date("2026-12-02T00:00:00Z"));
    expect(state.costs).toEqual({
      since: "2026-12-02T00:00:00.000Z",
      lanes: {},
    });
  }
});
