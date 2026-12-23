import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../contracts.ts";
import { forgetOwnedRun } from "../../run-ownership.ts";
import { evaluateSchedulingReload } from "../config-reload.ts";
import { pruneFailureLogs } from "../failure-log.ts";
import { loadedScheduling } from "../scheduling.ts";
import {
  isStale,
  readCommands,
  serveCommands,
  settleCommand,
} from "./commands.ts";
import { validateConfig } from "./config.ts";
import type { Supervisor } from "./context.ts";
import { recordStop } from "./intent.ts";
import type { LaunchPad } from "./launch.ts";
import { cancelRuns, cancelTargets, groupTarget } from "./processes.ts";
import { scan } from "./scan.ts";
import { save } from "./state.ts";
import { cancelled } from "./verbs.ts";

export function idleWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Re-verifies retained process identities of runs this supervisor no longer owns. */
async function releaseRetained({
  children,
  directory,
  probe,
  state,
}: Supervisor) {
  for (const record of Object.values(state.records)) {
    const target = groupTarget(record);
    if (
      !children.has(record.key) &&
      record.status !== "running" &&
      target !== undefined &&
      probe(target) === "dead"
    ) {
      delete record.pid;
      delete record.processGroupId;
      if (record.runId)
        await forgetOwnedRun(directory, record.runId).catch(() => {});
    }
  }
}

/** Takes over a changed configuration when it is valid and can change now. */
async function reloadConfig(ctx: Supervisor) {
  const { directory, state } = ctx;
  let candidate: unknown = null;
  try {
    candidate = JSON.parse(
      await readFile(join(directory, "config.json"), "utf8"),
    );
  } catch {
    /* invalid or incomplete replacement keeps last known good */
  }
  const decision = evaluateSchedulingReload(ctx.config, candidate, (value) =>
    validateConfig(value as Config),
  );
  ctx.config = decision.config;
  state.scheduling = loadedScheduling(ctx.config);
  state.configReload = {
    outcome: decision.outcome,
    errorCode: decision.errorCode,
    evaluatedAt: new Date().toISOString(),
  };
  if (decision.outcome === "applied") ctx.rescan = true;
}

/** Runs until the supervisor is told to stop and its last run has ended. */
export async function runLoop(
  ctx: Supervisor,
  pad: LaunchPad & { logsPrunedAt: number },
) {
  const { children, directory, history, signal, state } = ctx;
  let { logsPrunedAt } = pad;
  let stopRecorded = false;
  let boardProblem = "";
  // Commands, signals and the heartbeat are served every tick. The board is
  // read and scheduled every intervalSeconds, or on the next tick after
  // something that can change the outcome (`rescan`).
  let nextScan = 0;
  const tick = () =>
    signal.aborted && children.size
      ? new Promise<void>((resolve) => setTimeout(resolve, 100))
      : idleWait(1000, signal);
  while (!state.draining || children.size) {
    if (Date.now() - logsPrunedAt > 3600000) {
      logsPrunedAt = Date.now();
      await pruneFailureLogs(directory);
    }
    if (signal.aborted && !stopRecorded) {
      stopRecorded = true;
      await recordStop(directory, new Date().toISOString());
      state.draining = true;
    }
    await releaseRetained(ctx);
    // Retry any history append that failed earlier (no I/O when current).
    await history.sync(state.controlLog ?? []);
    await serveCommands(ctx);
    if (!state.draining) await reloadConfig(ctx);
    if (!state.draining && (ctx.rescan || performance.now() >= nextScan)) {
      ctx.rescan = false;
      // Half a tick of slack: a timer firing early must not cost a whole one.
      nextScan = performance.now() + ctx.config.intervalSeconds * 1000 - 500;
      const scanned = await scan(ctx, pad, boardProblem);
      boardProblem = scanned.boardProblem;
      if (!scanned.complete) {
        await tick();
        continue;
      }
    }
    await save(ctx);
    if (state.draining && !children.size) break;
    await tick();
  }
}

/**
 * After a fault nothing new starts, but live runs may continue for up to
 * their time budget, so the operator must still be able to end them. Storage
 * may be the fault: act first, record what can be recorded. Every other
 * command is left for the next supervisor.
 */
export async function drainAfterFault(ctx: Supervisor) {
  const { directory, signal, children } = ctx;
  let stopRecorded = false;
  while (children.size) {
    if (signal.aborted && !stopRecorded)
      stopRecorded = await recordStop(directory, new Date().toISOString()).then(
        () => true,
        () => false,
      );
    for (const { file, value: c } of await readCommands(ctx).catch(() => [])) {
      if (isStale(ctx, c)) continue;
      const at = c.at ?? new Date().toISOString();
      if (c.action === "cancel") {
        const result = cancelled(ctx, cancelRuns(ctx, cancelTargets(c)), c);
        await settleCommand(
          ctx,
          file,
          c,
          result.outcome,
          result.code,
          at,
        ).catch(() => {});
      } else if (c.action === "stop") {
        if (c.cancelActive) cancelRuns(ctx, () => true);
        await recordStop(directory, at)
          .then(() =>
            settleCommand(
              ctx,
              file,
              c,
              "applied",
              c.cancelActive ? "STOP_CANCEL" : "DRAINING",
              at,
            ),
          )
          .catch(() => {});
      }
    }
    await save(ctx).catch(() => {}); // Heartbeat, and the draining flag.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
