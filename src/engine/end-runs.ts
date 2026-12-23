import { join } from "node:path";
import { publishJson, storageFault } from "../io.ts";
import { probeProcess } from "../liveness.ts";
import {
  findUnsupervisedRuns,
  forgetOwnedRun,
  type UnsupervisedRun,
  unsupervisedRunsIn,
  usableState,
} from "../run-ownership.ts";
import { abandonRun, type Control, recordOutcome } from "./control-policy.ts";
import { acquireSupervisor } from "./supervisor-lease.ts";

/** Read while holding the lease, which then names this very process. */
const survivors = (control: string) =>
  findUnsupervisedRuns(
    control,
    Object.values(usableState(control)?.records ?? {}),
  ).runs;

/** The control-log outcome of an attempt, shared by the CLI and dashboard. */
export const endedOutcome = (result: EndedRuns) =>
  result.ended.length
    ? { outcome: "applied" as const, code: "UNSUPERVISED_ENDED" }
    : {
        outcome: "refused" as const,
        code: result.remaining.length
          ? "CLEANUP_UNVERIFIED"
          : "OWNERSHIP_UNPROVEN",
      };
export interface EndedRuns {
  ended: UnsupervisedRun[];
  /** Signalled, but something of the group is still there. */
  remaining: UnsupervisedRun[];
  /** Never signalled: not proven to be a run Crewplane launched. */
  unproven: UnsupervisedRun[];
  /** Why the outcome could not be saved. The next start then records it. */
  unrecorded?: string;
}

/**
 * End agents whose supervisor is gone. There is nobody to queue a cancel for,
 * so this does what the supervisor would: SIGTERM to the run's own process
 * group, SIGKILL after the grace, and a paused failure that only an explicit
 * retry clears. It holds the supervisor lease throughout, so no supervisor can
 * start meanwhile, and it signals only groups proven to be Crewplane's.
 *
 * Null when it does not apply: a supervisor owns the directory, or no matching
 * run is left. The caller then queues the command as usual.
 */
export async function endUnsupervisedRuns(options: {
  control: string;
  matches: (run: UnsupervisedRun) => boolean;
  id: string;
  value: Control;
  graceMs?: number;
  /** Told why the lease could not be taken although a matching run is left. */
  onBlocked?: (error: unknown) => void;
}): Promise<EndedRuns | null> {
  const { control, matches } = options;
  if (!unsupervisedRunsIn(control).some(matches)) return null;
  let release: Awaited<ReturnType<typeof acquireSupervisor>>;
  try {
    release = await acquireSupervisor(control);
  } catch (error) {
    // A supervisor owns these runs, or ownership is in doubt.
    options.onBlocked?.(error);
    return null;
  }
  try {
    const runs = survivors(control).filter(matches);
    if (!runs.length) return null;
    const unproven = runs.filter((run) => !run.verified);
    const results = await Promise.all(
      runs
        .filter((run) => run.verified)
        .map(async (run) => ({
          run,
          gone: await endGroup(control, run, options.graceMs ?? 3000),
        })),
    );
    const ended = results.filter((r) => r.gone).map((r) => r.run);
    const remaining = results.filter((r) => !r.gone).map((r) => r.run);
    const result: EndedRuns = { ended, remaining, unproven };
    // The agents are ended by now, whether or not that can be written down.
    await settle(options, result).catch((error) => {
      const fault = storageFault(error);
      if (fault === null) throw error;
      result.unrecorded = fault;
    });
    return result;
  } finally {
    await release();
  }
}

async function endGroup(
  control: string,
  run: UnsupervisedRun,
  graceMs: number,
): Promise<boolean> {
  const waitGone = async (ms: number) => {
    const until = Date.now() + ms;
    while (probeProcess(-run.pid) !== "dead") {
      if (Date.now() >= until) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  };
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-run.pid, name);
    } catch {
      /* the wait decides whether the group is gone */
    }
  };
  // Proven again right before the first signal. After it the group is watched
  // without a gap, so its id cannot have passed to another program.
  const current = survivors(control).find((r) => r.runId === run.runId);
  if (!current) return true;
  if (!current.verified || current.pid !== run.pid) return false;
  signal("SIGTERM");
  if (await waitGone(graceMs)) return true;
  signal("SIGKILL");
  return waitGone(graceMs);
}

async function settle(
  options: { control: string; id: string; value: Control },
  result: EndedRuns,
) {
  const { control, id, value } = options;
  const { ended } = result;
  const { outcome, code } = endedOutcome(result);
  const at = new Date().toISOString();
  const state = usableState(control);
  // An unreadable state records nothing; `recover` deals with it.
  if (state) {
    const runs = new Set(ended.map((run) => run.runId));
    for (const record of Object.values(state.records))
      if (record.runId && runs.has(record.runId)) {
        record.cancelledRun = record.runId;
        abandonRun(
          state,
          record,
          "The supervisor ended unexpectedly and the operator ended this run; inspect the worktree and retry explicitly",
        );
      }
    recordOutcome(state, `${id}.json`, value, outcome, code, at);
    await publishJson(join(control, "state.json"), state);
  }
  // Persisted first; only then is ownership given up.
  for (const run of ended)
    if (run.runId) await forgetOwnedRun(control, run.runId);
}
