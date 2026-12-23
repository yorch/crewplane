import type {
  CostModel,
  CostTally,
  CostTotals,
  LaneCosts,
  RecordState,
  SessionCost,
  State,
} from "../contracts.ts";
import { validId } from "../project.ts";
import { addTokens, type HarnessStream, safeModel } from "./harness.ts";

/**
 * Lasting totals of the cost harnesses reported. Money is whole micro-dollars,
 * so sums do not drift. A run is counted once: `costRun` on its record names
 * the last run counted and is saved together with the totals.
 */

/** Bounds of the persisted totals; what is beyond them goes to "other". */
export const maxCostLanes = 64;
export const maxCostModels = 12;

const maxUsd = 1e6;
const micros = (usd: number) => Math.round(usd * 1e6);
const usable = (usd: unknown): usd is number =>
  typeof usd === "number" && Number.isFinite(usd) && usd >= 0 && usd <= maxUsd;

/**
 * From 2.1.277 on, a resumed `claude -p` reports the session's whole cost so
 * far; before, only its own. An unnamed version could be either.
 */
export function claudeCostScope(
  version: string | undefined,
): "session" | "run" | "unknown" {
  const parts = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?![\d.])/.exec(version ?? "");
  if (!parts) return "unknown";
  const [major, minor, patch] = parts.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  const order = major - 2 || minor - 1 || patch - 277;
  return order >= 0 ? "session" : "run";
}

/** What a run itself cost, as far as the harness's report proves it. */
export interface RunCost {
  microUsd: number;
  /** The amount is a lower bound: the rest could not be told from earlier runs. */
  partial: boolean;
  /** Per model; null when the report does not say. */
  models: Record<string, number> | null;
}

/** A session that starts now: nothing is spent and nothing saved. */
const freshSession = (sessionId: string): SessionCost => ({
  sessionId,
  microUsd: 0,
  exact: true,
  models: {},
});
const isSessionCost = (value: unknown): value is SessionCost => {
  const cost = value as SessionCost | null;
  return (
    !!cost &&
    typeof cost === "object" &&
    typeof cost.sessionId === "string" &&
    (cost.microUsd === null || isCount(cost.microUsd)) &&
    typeof cost.exact === "boolean" &&
    (cost.models === undefined ||
      (!!cost.models &&
        typeof cost.models === "object" &&
        !Array.isArray(cost.models) &&
        Object.values(cost.models).every(isCount)))
  );
};

/** Notes that the harness has just started the record's session. */
export function startSessionCost(record: RecordState) {
  if (record.sessionId && record.harness === "claude")
    record.sessionCost = freshSession(record.sessionId);
}

/**
 * Makes sure, before a resumed run starts, that what its session had cost is
 * noted, or noted as unknown. A record of a version without totals has at most
 * its latest run's cost.
 */
export function openSessionCost(record: RecordState) {
  // Only Claude Code reports a figure for the whole session.
  if (!record.sessionId || record.harness !== "claude") {
    delete record.sessionCost;
    return;
  }
  const noted: unknown = record.sessionCost;
  if (isSessionCost(noted) && noted.sessionId === record.sessionId) return;
  const earlier =
    (noted === undefined || isSessionCost(noted)) &&
    // This version notes the run's own cost, which says nothing here.
    (record.costRun === undefined || record.costRun !== record.runId) &&
    record.costKnown === true &&
    usable(record.reportedCostUsd)
      ? micros(record.reportedCostUsd)
      : null;
  // Never exact: it may have been that run's cost alone.
  record.sessionCost = {
    sessionId: record.sessionId,
    microUsd: earlier,
    exact: false,
  };
}

/**
 * The run's own cost, and the session's cost for the next run. Null when it
 * reported none. A zero is not a report: Claude zeroes the result of a crashed
 * session, and OpenCode and Pi write 0 for a model they have no price for.
 */
export function settleRunCost(
  record: RecordState,
  stream: HarnessStream,
  harness: string,
  /** It ended normally, so that the harness saved its session. */
  clean: boolean,
): RunCost | null {
  const reported =
    stream.costKnown === true && usable(stream.reportedCostUsd)
      ? micros(stream.reportedCostUsd)
      : 0;
  const models = stream.costByModel
    ? Object.fromEntries(
        Object.entries(stream.costByModel).map(([m, usd]) => [m, micros(usd)]),
      )
    : null;
  if (harness !== "claude")
    return reported ? { microUsd: reported, partial: false, models } : null;
  const { sessionId } = record;
  // Without a session there is nothing to count on from.
  if (!sessionId)
    return reported ? { microUsd: reported, partial: false, models } : null;
  const before = record.sessionCost ?? freshSession(sessionId);
  record.sessionCost = before;
  if (!reported) return null;
  const scope = claudeCostScope(stream.harnessVersion);
  // Before 2.1.277 a run neither read nor saved its session's cost, so what the
  // session has saved is unchanged.
  if (scope === "run") return { microUsd: reported, partial: false, models };
  const base = before.microUsd;
  const saved = clean && scope === "session";
  record.sessionCost = {
    sessionId,
    // What the next run starts from: this figure when it was surely saved,
    // else at most the higher of the two.
    microUsd: saved ? reported : Math.max(base ?? 0, reported),
    exact: saved,
    ...(models ? { models } : {}),
  };
  if (base === null) return { microUsd: 0, partial: true, models: null };
  return {
    microUsd: Math.max(0, reported - base),
    partial:
      !before.exact || reported < base || (scope === "unknown" && base > 0),
    models: modelShares(models, before.models),
  };
}

function modelShares(
  now: Record<string, number> | null,
  before: Record<string, number> | undefined,
) {
  if (!now) return null;
  // One model in the whole session: the difference is its alone.
  if (Object.keys(now).length === 1) return now;
  if (!before) return null;
  return Object.fromEntries(
    Object.entries(now).map(([model, cost]) => [
      model,
      Math.max(
        0,
        cost - (Object.hasOwn(before, model) ? (before[model] ?? 0) : 0),
      ),
    ]),
  );
}

type Share = Pick<CostModel, "model" | "source"> & { microUsd: number };
/** Splits the run's cost over its models; what cannot be split stays one sum. */
function shares(cost: RunCost, single: Pick<CostModel, "model" | "source">) {
  const named = Object.entries(cost.models ?? {}).filter(([, n]) => n > 0);
  const [only] = named;
  if (only && named.length === 1)
    return [
      {
        model: only[0],
        source: "observed" as const,
        microUsd: cost.microUsd,
      },
    ];
  if (!named.length) return [{ ...single, microUsd: cost.microUsd }];
  const rest = cost.microUsd - named.reduce((sum, [, n]) => sum + n, 0);
  // Rounding only; anything more and the breakdown is not the run's.
  if (Math.abs(rest) > named.length + 1)
    return [
      { model: null, source: "several" as const, microUsd: cost.microUsd },
    ];
  named.sort((a, b) => b[1] - a[1]);
  return named.map(
    ([model, n], i): Share => ({
      model,
      source: "observed",
      microUsd: i ? n : n + rest,
    }),
  );
}

const emptyTally = (): CostTally => ({
  runs: 0,
  reported: 0,
  partial: 0,
  microUsd: 0,
});
function add(tally: CostTally, cost: RunCost | null, microUsd: number) {
  tally.runs = addTokens(tally.runs, 1);
  if (!cost) return;
  tally.reported = addTokens(tally.reported, 1);
  if (cost.partial) tally.partial = addTokens(tally.partial, 1);
  tally.microUsd = addTokens(tally.microUsd, microUsd);
}

/** The lane's row for a model, or its "other models" row once it has enough. */
function modelRow(
  lane: LaneCosts,
  key: Pick<CostModel, "harness" | "model" | "source">,
) {
  const same = (k: typeof key) =>
    lane.models.find(
      (row) =>
        row.harness === k.harness &&
        row.model === k.model &&
        row.source === k.source,
    );
  let row = same(key);
  if (!row && lane.models.length >= maxCostModels) {
    key = { harness: null, model: null, source: "other" };
    row = same(key);
  }
  if (!row) {
    row = { ...key, ...emptyTally() };
    lane.models.push(row);
  }
  return row;
}

/** Starts the totals; nothing that happened before is guessed. */
export function startCosts(state: State, now = new Date()) {
  if (costTotals(state)) return;
  if (state.costs !== undefined)
    console.error(
      "crewplane: the stored cost totals were not usable, so they start again now",
    );
  state.costs = { since: now.toISOString(), lanes: {} };
}

/**
 * Counts the record's latest run, once however often this is called. Without
 * totals (a state no supervisor of this version has started on) it does nothing.
 */
export function countRun(
  state: State,
  record: RecordState,
  cost: RunCost | null,
  /** The model the harness named in this run, else the configured one. */
  model: { observed?: string | undefined; configured?: string | null } = {
    observed: record.observedModel,
  },
) {
  const costs = costTotals(state);
  if (!costs || !record.runId || record.costRun === record.runId) return;
  record.costRun = record.runId;
  let lane = Object.hasOwn(costs.lanes, record.lane)
    ? costs.lanes[record.lane]
    : undefined;
  if (!lane) {
    lane = { ...emptyTally(), models: [] };
    if (Object.keys(costs.lanes).length < maxCostLanes)
      costs.lanes[record.lane] = lane;
    else {
      costs.other ??= lane;
      lane = costs.other;
    }
  }
  add(lane, cost, cost?.microUsd ?? 0);
  const observed = safeModel(model.observed);
  const configured = safeModel(model.configured);
  const single = {
    model: observed ?? configured ?? null,
    source: observed
      ? ("observed" as const)
      : configured
        ? ("configured" as const)
        : ("unknown" as const),
  };
  const parts: Share[] = cost
    ? shares(cost, single)
    : [{ ...single, microUsd: 0 }];
  // Parts beyond the bound share one row; the run is one run of it.
  const seen = new Set<CostModel>();
  for (const part of parts) {
    const row = modelRow(lane, {
      harness: record.harness ?? "codex",
      model: part.model,
      source: part.source,
    });
    if (seen.has(row)) row.microUsd = addTokens(row.microUsd, part.microUsd);
    else add(row, cost, part.microUsd);
    seen.add(row);
  }
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isTally = (value: unknown): value is CostTally => {
  const t = value as CostTally | null;
  return (
    !!t &&
    typeof t === "object" &&
    [t.runs, t.reported, t.partial, t.microUsd].every(isCount) &&
    t.reported <= t.runs &&
    t.partial <= t.reported
  );
};
const sources = ["observed", "configured", "unknown", "several", "other"];
const isLane = (value: unknown): value is LaneCosts =>
  isTally(value) &&
  Array.isArray((value as LaneCosts).models) &&
  // One more than the bound: the "other models" row.
  (value as LaneCosts).models.length <= maxCostModels + 1 &&
  (value as LaneCosts).models.every(
    (row) =>
      isTally(row) &&
      sources.includes(row.source) &&
      (row.model === null || safeModel(row.model) !== undefined) &&
      (row.harness === null ||
        ["codex", "pi", "claude", "opencode"].includes(row.harness)),
  );
/** The stored totals, or null when there are none or they are damaged. */
export function costTotals(state: Pick<State, "costs"> | null) {
  const costs: CostTotals | undefined = state?.costs;
  return costs &&
    typeof costs === "object" &&
    typeof costs.since === "string" &&
    costs.since.length <= 40 &&
    Number.isFinite(Date.parse(costs.since)) &&
    costs.lanes &&
    typeof costs.lanes === "object" &&
    !Array.isArray(costs.lanes) &&
    Object.keys(costs.lanes).length <= maxCostLanes &&
    Object.entries(costs.lanes).every(
      ([lane, value]) => validId(lane) && isLane(value),
    ) &&
    (costs.other === undefined || isLane(costs.other))
    ? costs
    : null;
}

/** A copy with nothing but the totals, for a state of doubtful origin. */
export function copyCosts(state: Pick<State, "costs">): CostTotals | null {
  const costs = costTotals(state);
  if (!costs) return null;
  const tally = (t: CostTally): CostTally => ({
    runs: t.runs,
    reported: t.reported,
    partial: t.partial,
    microUsd: t.microUsd,
  });
  const lane = (value: LaneCosts): LaneCosts => ({
    ...tally(value),
    models: value.models.map((row) => ({
      harness: row.harness,
      model: row.model,
      source: row.source,
      ...tally(row),
    })),
  });
  return {
    since: new Date(costs.since).toISOString(),
    lanes: Object.fromEntries(
      Object.entries(costs.lanes).map(([name, value]) => [name, lane(value)]),
    ),
    ...(costs.other ? { other: lane(costs.other) } : {}),
  };
}
