import type {
  Config,
  CostModel,
  CostTally,
  RecordState,
  State,
} from "../../contracts.ts";
import { validTaskId } from "../../project.ts";
import { costTotals } from "../cost-totals.ts";
import { addTokens } from "../harness.ts";
import { retiredUsage } from "../supervisor/state.ts";
import type { MissingFiles } from "./runtime-files.ts";
import { amount, clean, count, instant } from "./sanitize.ts";

const hour = 3600000;
const bucketCount = 24;
const maxLanes = 64;
const recentLimit = 10;

/** Retained operational-trace summaries, or null when the store is unreadable. */
export interface TraceCoverage {
  runs: Array<{ lane: string; startedAt: string }>;
  retentionLimited: boolean;
  incomplete: boolean;
}

const sum = (values: Array<number | null>) => {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
};
const positive = (value: unknown) => {
  const n = count(value);
  return n !== null && n > 0 ? n : null;
};

/** Counts and an amount; null when no run's cost is known, even in part. */
const tallyView = (tally: CostTally) => ({
  runs: tally.runs,
  reportedRuns: tally.reported,
  partialRuns: tally.partial,
  costUsd:
    tally.reported > tally.partial || tally.microUsd > 0
      ? tally.microUsd / 1e6
      : null,
});
const sumTallies = (tallies: CostTally[]): CostTally => {
  const total = { runs: 0, reported: 0, partial: 0, microUsd: 0 };
  for (const tally of tallies)
    for (const key of ["runs", "reported", "partial", "microUsd"] as const)
      total[key] = addTokens(total[key], tally[key]);
  return total;
};
/** The lasting totals of reported cost; null when none are kept yet. */
function costsView(state: State | null) {
  const costs = costTotals(state);
  if (!costs) return null;
  const lanes = [
    ...Object.entries(costs.lanes)
      .map(([lane, value]) => ({ lane: clean(lane, 64), value }))
      .sort((a, b) => (a.lane ?? "").localeCompare(b.lane ?? "")),
    ...(costs.other ? [{ lane: null, value: costs.other }] : []),
  ];
  const modelView = (row: CostModel) => ({
    harness: row.harness,
    model: row.model,
    modelSource: row.source,
    ...tallyView(row),
  });
  const models = new Map<string, CostModel[]>();
  for (const { value } of lanes)
    for (const row of value.models) {
      const key = JSON.stringify([row.harness, row.model, row.source]);
      models.set(key, [...(models.get(key) ?? []), row]);
    }
  return {
    semantics: "reported-by-harnesses-not-billing-totals",
    since: instant(costs.since),
    total: tallyView(sumTallies(lanes.map((l) => l.value))),
    // A null lane is the sum of the agents beyond the bound.
    agents: lanes.map(({ lane, value }) => ({
      lane,
      ...tallyView(value),
      models: value.models.map(modelView),
    })),
    // A run that used several models is a run of each of them.
    models: [...models.values()]
      .flatMap(([first, ...rest]) =>
        first ? [modelView({ ...first, ...sumTallies([first, ...rest]) })] : [],
      )
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1)),
  };
}

/**
 * Per-lane and total usage derived only from what the runtime retains:
 * supervisor state records (run timestamps for the last hour, latest-run
 * timing, reported token and cost counters) and operational-trace metadata
 * (run starts, for the 24h series). Unknown is null, never 0.
 */
export function usageView(
  state: State | null,
  config: Config | null,
  traces: TraceCoverage | null,
  now = Date.now(),
  missing: MissingFiles = { state: false, config: false },
) {
  const records: RecordState[] = Object.values(state?.records ?? {}).filter(
    (r): r is RecordState => typeof r === "object" && r !== null,
  );
  // One source for every cap, so a lane's cap and the default it falls back to
  // can never come from two different configurations: the installed
  // configuration when it is readable, else (global defaults only; no lane has
  // its own cap then) the values the running supervisor loaded. The loaded
  // values are shown beside the configured ones, never mixed into them.
  const loaded = state?.scheduling;
  const loadedCaps = loaded
    ? {
        maxRunsPerHour: positive(loaded.maxRunsPerHour),
        maxRunMinutes: positive(loaded.maxRunMinutes),
      }
    : null;
  const configuredCaps = config
    ? {
        maxRunsPerHour: positive(config.maxRunsPerHour),
        maxRunMinutes: positive(config.maxRunMinutes),
      }
    : null;
  const capSource = configuredCaps
    ? "configured"
    : loadedCaps
      ? "loaded"
      : null;
  const defaults = configuredCaps ?? loadedCaps;
  const globalRuns = defaults?.maxRunsPerHour ?? null;
  const globalMinutes = defaults?.maxRunMinutes ?? null;
  const lanes = [
    ...new Set([
      ...Object.keys(config?.lanes ?? {}),
      ...records.map((r) => r.lane),
      ...Object.keys(state?.retiredRuns ?? {}),
      ...Object.keys(state?.retiredUsage ?? {}),
    ]),
  ]
    .filter((lane) => typeof lane === "string" && lane.length > 0)
    .sort()
    .slice(0, maxLanes);
  const start0 = Math.floor(now / hour) * hour - (bucketCount - 1) * hour;
  const bucketStarts = Array.from(
    { length: bucketCount },
    (_, i) => start0 + i * hour,
  );
  const oldestTrace = traces?.runs.length
    ? Math.min(...traces.runs.map((r) => Date.parse(r.startedAt)))
    : null;
  // A bucket is measured only when the trace store demonstrably existed for
  // all of it: some retained run started before the bucket did (or, when
  // retention pruned older runs, strictly before it), and no page was missed.
  // A store that did not exist yet, or holds no run older than the bucket,
  // says nothing about it: unknown, never a measured zero.
  const covered = (start: number) =>
    traces !== null &&
    !traces.incomplete &&
    oldestTrace !== null &&
    (traces.retentionLimited ? start > oldestTrace : start >= oldestTrace);
  const seriesFor = (lane: string | null) =>
    bucketStarts.map((start) =>
      covered(start)
        ? (traces?.runs ?? []).filter(
            (r) =>
              (lane === null || r.lane === lane) &&
              Date.parse(r.startedAt) >= start &&
              Date.parse(r.startedAt) < start + hour,
          ).length
        : null,
    );
  const laneViews = lanes.map((lane) => {
    const own = records.filter((r) => r.lane === lane);
    const laneConfig = config?.lanes?.[lane];
    const stamps = own
      .flatMap((r) => (Array.isArray(r.runs) ? r.runs : []))
      .concat(state?.retiredRuns?.[lane] ?? [])
      .filter((at) => typeof at === "number" && at <= now && at > now - hour);
    // Lane-own caps exist only in the installed configuration.
    const laneRuns =
      capSource === "configured" ? positive(laneConfig?.maxRunsPerHour) : null;
    const cap = laneRuns ?? globalRuns;
    const laneMinutes =
      capSource === "configured" ? positive(laneConfig?.maxRunMinutes) : null;
    const finished = own
      .flatMap((r) => {
        const started = Date.parse(r.startedAt ?? "");
        const ended = Date.parse(r.finishedAt ?? "");
        if (!Number.isFinite(started) || !Number.isFinite(ended)) return [];
        if (ended < started) return [];
        return [
          {
            task: validTaskId(r.task ?? "") ? r.task : null,
            startedAt: instant(r.startedAt),
            finishedAt: instant(r.finishedAt),
            durationMs: ended - started,
            status: ["running", "idle", "paused"].includes(r.status)
              ? r.status
              : null,
          },
        ];
      })
      .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""))
      .slice(0, recentLimit);
    // Only a record whose counter is a usable number reports the dimension.
    const input = own.filter(
      (r) => r.inputTokensKnown === true && count(r.inputTokens) !== null,
    );
    const output = own.filter(
      (r) => r.outputTokensKnown === true && count(r.outputTokens) !== null,
    );
    const retired = retiredUsage(state, lane);
    const costCap = amount(laneConfig?.maxCostUsdPerRun);
    const costs = own
      .flatMap((r) => {
        const costUsd = r.costKnown === true ? amount(r.reportedCostUsd) : null;
        if (costUsd === null) return [];
        return [
          {
            task: validTaskId(r.task ?? "") ? r.task : null,
            at: instant(r.finishedAt) ?? instant(r.startedAt),
            costUsd,
            overCap: costCap === null ? null : costUsd > costCap,
          },
        ];
      })
      .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
      .slice(0, recentLimit);
    return {
      lane: clean(lane, 64) ?? "",
      enabled: laneConfig ? laneConfig.enabled === true : null,
      runs: {
        lastHour: state ? stamps.length : null,
        cap,
        capSource: laneRuns !== null ? "lane" : cap !== null ? "default" : null,
        remaining:
          state && cap !== null ? Math.max(0, cap - stamps.length) : null,
      },
      durations: {
        maxRunMinutes: laneMinutes ?? globalMinutes,
        recent: finished,
        recordedRuns: finished.length,
      },
      tokens: {
        semantics: "reported-counters-not-billing-totals",
        input: sum([
          ...input.map((r) => count(r.inputTokens)),
          retired?.inputRecords ? retired.input : null,
        ]),
        output: sum([
          ...output.map((r) => count(r.outputTokens)),
          retired?.outputRecords ? retired.output : null,
        ]),
        recordsReportingInput: input.length + (retired?.inputRecords ?? 0),
        recordsReportingOutput: output.length + (retired?.outputRecords ?? 0),
        retainedRecords: own.length,
        // Finished records no longer held one by one; the sums include them.
        retiredRecords: retired?.records ?? 0,
      },
      cost: {
        semantics: "reported-per-invocation-observations-not-billing-totals",
        maxCostUsdPerRun: costCap,
        recent: costs,
        maxObservedUsd: costs.length
          ? Math.max(...costs.map((c) => c.costUsd))
          : null,
        anyOverCap:
          costCap === null || !costs.length
            ? null
            : costs.some((c) => c.overCap === true),
        // They had reported a cost too; only the totals in `costs` hold it.
        retiredRecords: retired?.costRecords ?? 0,
      },
      series: seriesFor(lane),
    };
  });
  const tokensIn = sum(laneViews.map((l) => l.tokens.input));
  const tokensOut = sum(laneViews.map((l) => l.tokens.output));
  return {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    window: {
      runsLastHourMs: hour,
      bucket: "hour",
      bucketStarts: bucketStarts.map((t) => new Date(t).toISOString()),
    },
    total: {
      runsLastHour: state
        ? (sum(laneViews.map((l) => l.runs.lastHour)) ?? 0)
        : null,
      tokens: {
        semantics: "reported-counters-not-billing-totals",
        input: tokensIn,
        output: tokensOut,
      },
      series: seriesFor(null),
    },
    caps: {
      source: capSource,
      // No configuration is installed yet, as opposed to an unreadable one.
      configMissing: config === null && missing.config,
      // The configured `maxRunsPerHour` applies to each lane separately; it is
      // the default a lane without its own cap falls back to, not a total.
      perLaneDefault: defaults
        ? {
            maxRunsPerHour: defaults.maxRunsPerHour,
            maxRunMinutes: defaults.maxRunMinutes,
          }
        : null,
      loaded: loadedCaps,
      loadedDiffers:
        configuredCaps && loadedCaps
          ? configuredCaps.maxRunsPerHour !== loadedCaps.maxRunsPerHour ||
            configuredCaps.maxRunMinutes !== loadedCaps.maxRunMinutes
          : null,
    },
    costs: costsView(state),
    lanes: laneViews,
    coverage: {
      counters: {
        source: "supervisor state records",
        state: state ? "available" : missing.state ? "missing" : "unavailable",
        retainedRecords: records.length,
        retiredRecords: laneViews.reduce(
          (n, l) => n + l.tokens.retiredRecords,
          0,
        ),
        note: "Token counters and costs exist only for records whose provider reported them. The supervisor retires old finished records: their token counters stay in the sums (from the version that began to keep them). These are not lifetime totals. Reported costs are added up apart, in `costs`, for every run ended since `costs.since`.",
      },
      durations: {
        source: "supervisor state records (latest run of each record)",
        complete: false,
      },
      series: {
        source: "operational traces",
        state: traces ? "available" : "unavailable",
        retainedRuns: traces?.runs.length ?? null,
        oldestRetainedAt:
          oldestTrace === null ? null : new Date(oldestTrace).toISOString(),
        retentionLimited: traces?.retentionLimited ?? null,
        incomplete: traces?.incomplete ?? null,
        // True when no bucket of the window is unknown.
        complete: bucketStarts.every(covered),
        note: "A bucket is null when retained trace history does not cover it (no store yet, no retained run older than the bucket, or older runs pruned); zero is only reported for covered buckets.",
      },
      ledger: {
        connected: false,
        note: "There is no per-request usage ledger.",
      },
    },
  };
}
