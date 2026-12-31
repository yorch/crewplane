import { realpathSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../board.ts";
import type { Config, State, Work } from "../contracts.ts";
import { bindControl, ensureControlDirectory } from "../control.ts";
import { storageFault } from "../io.ts";
import { probeProcess } from "../liveness.ts";
import { registerSupervisor } from "../update.ts";
import { createHistoryWriter } from "./control-history.ts";
import { createDecisionWriter } from "./decision-history.ts";
import { evaluateOrchestration } from "./orchestration.ts";
import { validateConfig } from "./supervisor/config.ts";
import type { Board, ServeOptions, Supervisor } from "./supervisor/context.ts";
import { causeOf } from "./supervisor/git.ts";
import { drainAfterFault, runLoop } from "./supervisor/loop.ts";
import { assertSwitches, readState, startUp } from "./supervisor/startup.ts";
import { save } from "./supervisor/state.ts";
import { acquireSupervisor } from "./supervisor-lease.ts";

export type { Config, Lane, RecordState, State, Work } from "../contracts.ts";
export { validateConfig } from "./supervisor/config.ts";
export { gitLocation } from "./supervisor/git.ts";
export { idleWait } from "./supervisor/loop.ts";
export { command } from "./supervisor/prepare.ts";
export { progress } from "./supervisor/progress.ts";
export { boundedNotes } from "./supervisor/prompt.ts";
export { compactHistory, emptyState } from "./supervisor/state.ts";

export function plan(
  board: Board,
  state: State,
  config: Config,
  now = Date.now(),
): Work[] {
  return evaluateOrchestration(board, state, config, now).work;
}

/** Printed at the time of the fault: the drain can take as long as a run may. */
function faultNotice(
  { children, directory, state, store }: Supervisor,
  error: unknown,
) {
  const cause = causeOf(error);
  const fault = storageFault(error);
  const live = [...children.keys()].flatMap((key) => {
    const record = state.records[key];
    const pid = record?.processGroupId ?? record?.pid;
    return record && pid
      ? [
          `${record.lane}${record.task ? ` on ${record.task}` : ""} (PID ${pid})`,
        ]
      : [];
  });
  return [
    `crewplane: supervisor fault: ${cause}${fault ? `: ${fault}. Check the control directory ${directory} and the project store ${store}` : ""}. It starts nothing more`,
    live.length
      ? `and ends after its live runs: ${live.join(", ")}. End them now with \`crewplane cancel --all true\`; if that cannot be queued either, end each with \`kill -TERM -- -PID\``
      : "and ends now",
  ].join(" ");
}

/**
 * `directory` is the private control directory (see src/control.ts); the board
 * and operational traces live in `options.store` (default: the project store),
 * which is the only location children are told about.
 */
export async function serve(
  initialConfig: Config,
  directory: string,
  signal: AbortSignal,
  options: ServeOptions = {},
) {
  const probe = options.probe ?? probeProcess;
  const startedAt = new Date().toISOString();
  const readBoard = options.readBoard ?? snapshot;
  const config = validateConfig(initialConfig);
  await ensureControlDirectory(directory);
  const store =
    options.store ??
    (process.env.CREWPLANE_COORD_DIR || join(config.root, ".crewplane-state"));
  // Refuse a control directory that belongs to another checkout or a moved
  // repository before taking its lease or reading its state.
  await bindControl(store, directory, {
    primaryRoot: realpathSync(config.root),
    gitCommon: options.gitCommon,
  });
  const release = await acquireSupervisor(directory);
  // Announce supervision so the per-user updater never replaces this binary.
  const unregister = await registerSupervisor(process.env, {
    store,
    control: directory,
  });
  const statePath = join(directory, "state.json");
  let adopted: ReturnType<typeof readState>;
  try {
    adopted = readState(directory, statePath, probe);
    assertSwitches(directory, config, adopted.state);
  } catch (error) {
    await unregister();
    await release();
    throw error;
  }
  const { state } = adopted;
  // Best-effort, derived copy of the control log for paging back (see
  // control-history.ts). Never throws; a failure is counted into the state.
  const history = createHistoryWriter(directory, options.controlHistory);
  await history.start(state.controlLog ?? [], state.controlSeq ?? 0);
  // Also best effort: what was asked and answered (see decision-history.ts).
  const decisions = createDecisionWriter(directory, options.decisionHistory);
  await decisions.start();
  const ctx: Supervisor = {
    directory,
    store,
    statePath,
    commandsDir: join(directory, "commands"),
    signal,
    startedAt,
    options,
    probe,
    readBoard,
    history,
    decisions,
    state,
    config,
    previousGeneration: undefined,
    rescan: true,
    saving: Promise.resolve(),
    children: new Map(),
    settling: new Map(),
    cancelTimers: new Map(),
  };
  try {
    await runLoop(ctx, await startUp(ctx, adopted.endedRuns));
  } catch (error) {
    state.draining = true;
    console.error(faultNotice(ctx, error));
    await drainAfterFault(ctx);
    throw error;
  } finally {
    await Promise.allSettled([...ctx.settling.values()]);
    state.running = false;
    state.draining = true;
    let persisted = false;
    let cause: unknown;
    for (let attempt = 0; attempt < 3 && !persisted; attempt++) {
      try {
        await save(ctx);
        persisted = true;
      } catch (error) {
        cause = error; // Bounded recovery.
      }
    }
    if (!persisted)
      // biome-ignore lint/correctness/noUnsafeFinally: persistence failure must retain exclusive ownership.
      throw new Error(
        `The supervisor has ended, but its final state could not be saved in ${statePath}: ${storageFault(cause) ?? causeOf(cause)}. Its last runs are not recorded there. Once that file can be written, run \`crewplane start\`: it takes over the lease left behind and pauses unfinished runs`,
      );
    await unregister();
    // An abandoned (timed-out) history append must not outlive the lease; the
    // wait is bounded and never blocks shutdown beyond it.
    await history.settled();
    await decisions.settled();
    await release();
  }
}
