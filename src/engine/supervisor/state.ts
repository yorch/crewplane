import type { Lane, RecordState, State } from "../../contracts.ts";
import { publishJson } from "../../io.ts";
import type { Supervisor } from "./context.ts";

/** The state of a supervisor that has never run. */
export const emptyState = (): State => ({
  version: 1,
  running: false,
  checkedAt: "",
  pid: process.pid,
  draining: false,
  held: [],
  commands: [],
  records: {},
  notices: {},
});

/** Whether a process of the record may still be alive. */
export const unverified = (r: RecordState) =>
  r.status === "running" ||
  !!r.pid ||
  !!r.processGroupId ||
  r.cleanupUnverified === true;

/** Moves the revision that pins the lane's widening commands. */
export const bumpLane = (state: State, name: string) => {
  state.laneRev ??= {};
  state.laneRev[name as Lane] = (state.laneRev[name as Lane] ?? 0) + 1;
};

/**
 * The only place a record's status or pause kind changes. The lane revision
 * is the pin every widening control carries (`expectRev`): it moves exactly
 * when a record's status or pause kind actually changes, so re-asserting the
 * state a record already has (a scheduling pass that re-pauses a lane still
 * blocked by retained ownership) never invalidates an operator's pin. The
 * control handlers pass `bump: false` and bump once per batch themselves.
 * `pauseKind` `undefined` keeps the current kind, `null` clears it; an absent
 * kind and a cleared kind are the same state.
 */
export const transition = (
  state: State,
  record: RecordState,
  status: RecordState["status"],
  pauseKind?: RecordState["pauseKind"] | null,
  bump = true,
) => {
  const before = { status: record.status, pauseKind: record.pauseKind };
  record.status = status;
  if (pauseKind === null) delete record.pauseKind;
  else if (pauseKind !== undefined) record.pauseKind = pauseKind;
  const changed =
    before.status !== record.status ||
    (before.pauseKind ?? null) !== (record.pauseKind ?? null);
  if (bump && changed) bumpLane(state, record.lane);
  return changed;
};

/**
 * Persists the state as it is now. Writes never overlap or overtake each other,
 * and a failed one does not stop the next.
 */
export const save = (ctx: Supervisor) => {
  const { state, history, options, statePath } = ctx;
  state.checkedAt = new Date().toISOString();
  const historyStats = history.stats();
  if (historyStats) state.controlHistory = historyStats;
  else delete state.controlHistory;
  const copy = structuredClone(state);
  ctx.saving = ctx.saving
    .catch(() => {})
    .then(() => (options.writeState ?? publishJson)(statePath, copy));
  return ctx.saving;
};

/** Retire terminal task identities while preserving hourly budget evidence. */
export function compactHistory(
  state: State,
  liveTasks: ReadonlySet<string>,
  now = Date.now(),
) {
  const recent = (at: number) => at <= now && now - at < 3600000;
  const retired = state.retiredRuns ?? {};
  for (const [lane, runs] of Object.entries(retired)) {
    const kept = runs?.filter(recent) ?? [];
    if (kept.length) retired[lane] = kept;
    else delete retired[lane];
  }
  const resolved = Object.values(state.records)
    .filter(
      (record) =>
        record.task &&
        !liveTasks.has(record.task) &&
        record.status !== "running" &&
        !record.pid &&
        !record.processGroupId &&
        !record.cleanupUnverified,
    )
    .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
  for (const record of resolved.slice(100)) {
    retired[record.lane] = [
      ...(retired[record.lane] ?? []),
      ...record.runs.filter(recent),
    ];
    delete state.records[record.key];
  }
  // At most 60 runs can authorize a lane in one hour. Keep the latest 60
  // timestamps, including duplicates: they preserve every supported budget refusal.
  for (const [lane, runs] of Object.entries(retired))
    if (runs) retired[lane] = runs.sort((a, b) => a - b).slice(-60);
  state.retiredRuns = retired;
}
