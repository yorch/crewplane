import { forgetOwnedRun } from "../../run-ownership.ts";
import type { Supervisor } from "./context.ts";
import { readOutput } from "./output.ts";
import { clearCancelTimer, signalGroup } from "./processes.ts";
import type { Run } from "./run.ts";
import { settleFault, settleRun } from "./settle.ts";

/**
 * Watches a child until its outcome is persisted. Call it in the same step as
 * `spawn`: a launch error is emitted right after that step.
 */
export function supervise(ctx: Supervisor, run: Run) {
  const { options, children, settling } = ctx;
  const { child, record, runId, work } = run;
  const flush = readOutput(ctx, run);
  let finished = false;
  let deadlineDrainTimer: ReturnType<typeof setTimeout> | undefined;
  let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
  const complete = async (
    code: number | null,
    exitSignal: NodeJS.Signals | null,
  ) => {
    clearTimeout(timer);
    clearTimeout(deadlineDrainTimer);
    clearTimeout(exitDrainTimer);
    flush();
    await settleRun(ctx, run, code, exitSignal);
  };
  const done = (
    code: number | null,
    exitSignal: NodeJS.Signals | null = null,
  ) => {
    if (finished) return;
    finished = true;
    const completion = complete(code, exitSignal)
      .catch((error) => settleFault(ctx, run, error))
      .then(async () => {
        // The outcome is persisted; a retained group keeps its record.
        if (!record.pid && !record.processGroupId)
          await forgetOwnedRun(ctx.directory, runId).catch(() => {
            // Proven gone, so the next start removes it.
          });
      })
      .finally(() => {
        children.delete(work.key);
        ctx.rescan = true;
        settling.delete(work.key);
        clearCancelTimer(ctx, work.key);
      });
    settling.set(work.key, completion);
    void completion.catch(() => {});
  };
  const timer = setTimeout(
    () => {
      run.timedOut = true;
      signalGroup(record, "SIGTERM");
      deadlineDrainTimer = setTimeout(
        () => done(1),
        options.cleanupGraceMs ?? 1000,
      );
    },
    options.runTimeoutMs ??
      (ctx.config.lanes[work.lane]?.maxRunMinutes ?? ctx.config.maxRunMinutes) *
        60000,
  );
  child.on("error", (error: NodeJS.ErrnoException) => {
    // Also emitted when a signal could not be sent; that is no launch.
    if (child.pid === undefined) run.launchError = error.code ?? "unknown";
    done(1);
  });
  child.on("close", (code, exitSignal) => {
    run.closed = true;
    clearTimeout(deadlineDrainTimer);
    clearTimeout(exitDrainTimer);
    done(code, exitSignal);
  });
  child.on("exit", (code, exitSignal) => {
    if (finished) return;
    exitDrainTimer = setTimeout(
      () => done(code, exitSignal),
      options.stdioGraceMs ?? 1000,
    );
  });
  child.stdin?.on("error", () => {});
}
