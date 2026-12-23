import { randomUUID } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { RecordState } from "../../contracts.ts";
import { publishJson } from "../../io.ts";
import { coordinatorOf } from "../../project.ts";
import { countRun, settleRunCost } from "../cost-totals.ts";
import {
  describeExit,
  pruneFailureLogs,
  writeFailureLog,
} from "../failure-log.ts";
import { type FinalResult, validFinal } from "../harness.ts";
import type { RunOutcome } from "../operational-traces.ts";
import {
  awaitsReply,
  evaluateTurnWait,
  takenOverRequests,
} from "../wait-policy.ts";
import type { Board, Supervisor } from "./context.ts";
import { returnNotes } from "./notes.ts";
import { groupTarget, signalGroup } from "./processes.ts";
import { progress } from "./progress.ts";
import type { Run } from "./run.ts";
import { markSeen } from "./seen.ts";
import { save, transition } from "./state.ts";

/** A process of the run outlived SIGKILL: its ownership must be kept. */
class GroupStuck extends Error {
  constructor() {
    super("Process group cleanup unverified");
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const groupAlive = ({ probe }: Supervisor, record: RecordState) => {
  const target = groupTarget(record);
  return target !== undefined && probe(target) !== "dead";
};
/** Ends what is left of the run's process group, or fails. */
async function endGroup(ctx: Supervisor, record: RecordState) {
  // The first proof that the group is gone is final: probing again can
  // only turn it back into doubt (a busy host defeats the zombie scan).
  const groupGone = async () => {
    const until = Date.now() + (ctx.options.cleanupGraceMs ?? 1000);
    while (groupAlive(ctx, record)) {
      if (Date.now() >= until) return false;
      await sleep(20);
    }
    return true;
  };
  signalGroup(record, "SIGTERM");
  if (await groupGone()) return;
  signalGroup(record, "SIGKILL");
  if (!(await groupGone())) throw new GroupStuck();
}

/** Copies the permission denials the harness reported, if any. */
function recordReport({ record, stream }: Run) {
  if (stream.permissionDenialsKnown === true) {
    record.permissionDenials = stream.permissionDenials ?? 0;
    record.permissionDenialsKnown = true;
  } else {
    delete record.permissionDenials;
    delete record.permissionDenialsKnown;
  }
}

/**
 * Adds the run to the lasting cost totals and notes its own cost, once: the
 * mark on the record and the totals are always in the same save.
 */
function recordCost({ state }: Supervisor, run: Run, clean: boolean) {
  const { adapter, configuredModel, record, runId, stream } = run;
  // Nothing ran, so there was nothing to report.
  if (run.launchError || record.costRun === runId) return;
  const cost = settleRunCost(record, stream, adapter.id, clean);
  if (cost && !cost.partial) {
    record.reportedCostUsd = cost.microUsd / 1e6;
    record.costKnown = true;
  } else {
    delete record.reportedCostUsd;
    delete record.costKnown;
  }
  countRun(state, record, cost, {
    observed: stream.observedModel,
    configured: configuredModel,
  });
  record.costRun = runId;
}

/**
 * The board after the run. A momentarily unreadable board must not cost a
 * finished run its result; without one, progress is unknown, not absent.
 */
async function boardAfter(ctx: Supervisor) {
  let current: Board | undefined;
  for (let attempt = 0; !current && attempt < 5; attempt++) {
    if (attempt) await sleep(500);
    current = await ctx.readBoard(ctx.config.root).catch(() => undefined);
  }
  return current;
}

/** Best-effort: a log that cannot be written must not cost the outcome. */
async function keepErrorOutput(
  { directory }: Supervisor,
  { adapter, errorOutput, record, runId, work }: Run,
  exit: string,
): Promise<"none" | "lost" | "kept"> {
  const kept = errorOutput.read();
  if (!kept.text) return "none";
  try {
    record.failureLog = await writeFailureLog(
      directory,
      {
        runId,
        lane: work.lane,
        task: work.task,
        harness: adapter.id,
        exit,
        at: new Date().toISOString(),
      },
      kept,
    );
  } catch (error) {
    console.error(
      `crewplane: the error output of ${work.lane} could not be kept (${(error as NodeJS.ErrnoException).code ?? "unknown"})`,
    );
    return "lost";
  }
  console.error(
    `crewplane: ${work.lane} failed (${exit}); error output: ${join(directory, record.failureLog)}`,
  );
  await pruneFailureLogs(directory);
  return "kept";
}

/** What one finished run amounts to. */
interface Verdict {
  code: number | null;
  /** The result, when the harness reported a usable one. */
  final: FinalResult | null;
  /** Something the agent started still holds its output open. */
  forcedDrain: boolean;
  cancelled: boolean;
  /** It says ready, but was denied actions on the way. */
  deniedReady: boolean;
  budgetReached: boolean;
}
/** A completed turn: nothing about it needs a second look. */
const isClean = (run: Run, v: Verdict): v is Verdict & { final: FinalResult } =>
  v.final !== null &&
  v.code === 0 &&
  !v.cancelled &&
  !run.timedOut &&
  !run.traceIOFailed &&
  !v.forcedDrain &&
  !v.deniedReady &&
  !v.budgetReached;

/** How the run itself ended, whatever the lane does next. */
function outcomeOf(run: Run, v: Verdict): RunOutcome {
  if (v.cancelled) return "cancelled";
  if (run.timedOut) return "timed-out";
  if (v.budgetReached) return "budget";
  if (!isClean(run, v)) return "failed";
  return v.final.state === "needs_operator" ? "decision" : "finished";
}

/** Why the lane pauses after the run, for the operator; null when it does not. */
function pauseReason(
  run: Run,
  v: Verdict,
  detail: { group: number | undefined; exit: string; silent: boolean },
  wait: ReturnType<typeof evaluateTurnWait>["reason"],
) {
  if (v.cancelled && !v.forcedDrain)
    return "Cancelled by operator; retry when ready";
  if (run.timedOut) return "Time budget reached";
  if (v.budgetReached) return "Native budget cap reached; inspect before retry";
  if (v.forcedDrain)
    return `The agent exited, but something it started still holds its output open${detail.group ? ` (it began in process group ${detail.group})` : ""}. Find and end it, then retry and confirm the cleanup`;
  if (run.traceIOFailed) return "Operational trace persistence unavailable";
  if (v.deniedReady)
    return "Native permission denials recorded; inspect lane policy before accepting ready";
  if (v.code !== 0)
    return `CLI run failed (${detail.exit})${detail.silent && !run.launchError ? "; it wrote no error output" : ""}`;
  if (!v.final) return "No valid final result; inspect before retry";
  if (v.final.state === "needs_operator") return "Operator input needed";
  if (wait === "operator") return "Operator hold";
  if (wait === "no-progress")
    return "Two runs without recorded progress; inspect before retry";
  return null;
}
function pauseKind(
  v: Verdict,
  paused: boolean,
  wait: ReturnType<typeof evaluateTurnWait>["reason"],
): RecordState["pauseKind"] | null {
  if (v.deniedReady || v.budgetReached) return "failure";
  if (!paused) return null;
  if (wait === "operator")
    return v.final?.state === "needs_operator" ? "decision" : "operator";
  return wait === "no-progress" ? "no-progress" : "failure";
}

const logFinished = ({ record, work }: Run) =>
  console.log(
    JSON.stringify({
      lane: work.lane,
      event: "finished",
      code: record.exitCode,
      status: record.status,
    }),
  );

/**
 * Turns an ended process into its recorded outcome: processes gone, result
 * read, verdict on the record, trace finished, state saved. In that order: the
 * caller releases the run only after the save.
 */
export async function settleRun(
  ctx: Supervisor,
  run: Run,
  code: number | null,
  exitSignal: NodeJS.Signals | null,
) {
  const { state, options } = ctx;
  const { adapter, child, cwd, output, record, stream, trace, work } = run;
  if (groupAlive(ctx, record)) await endGroup(ctx, record);
  const stdioDeadline = Date.now() + (options.stdioGraceMs ?? 1000);
  while (!run.closed && Date.now() < stdioDeadline) await sleep(20);
  const forcedDrain = !run.closed;
  if (forcedDrain) record.cleanupUnverified = true;
  child.stdout?.destroy();
  child.stderr?.destroy();
  record.exitCode = code ?? 1;
  if (exitSignal) record.exitSignal = exitSignal;
  record.finishedAt = new Date().toISOString();
  const group = record.processGroupId;
  delete record.pid;
  delete record.processGroupId;
  const outcome = await adapter.finalize(stream, output);
  const reported: unknown = outcome.final;
  const final =
    validFinal(reported) && !stream.invalid && stream.sessionId
      ? reported
      : null;
  recordReport(run);
  recordCost(
    ctx,
    run,
    code === 0 &&
      exitSignal === null &&
      !run.timedOut &&
      record.cancelRequested !== true,
  );
  // However the harness reacted to SIGTERM, a cancelled run is not a
  // completed turn and must wait for the operator.
  const cancelled = record.cancelRequested === true;
  delete record.cancelRequested;
  if (cancelled && !forcedDrain) record.cancelledRun = run.runId;
  const verdict: Verdict = {
    code,
    final,
    forcedDrain,
    cancelled,
    deniedReady:
      final?.state === "ready" &&
      (record.permissionDenials ?? 0) > 0 &&
      work.task !== null,
    budgetReached: stream.budgetExceeded === true,
  };
  if (final && outcome.persist) await publishJson(output, final);
  const current = await boardAfter(ctx);
  const board = current ?? run.board;
  const after = await progress(
    board,
    cwd,
    work,
    coordinatorOf(ctx.config),
    run.location,
  );
  const wait = evaluateTurnWait({
    // A note is a new reason to run, the watchdog's too: it is sent once per
    // problem, so it cannot keep an idle coordinator going, and one look at a
    // problem that needs nothing must not pause it.
    previousNoProgress:
      work.lane === coordinatorOf(ctx.config) &&
      (run.notes.length > 0 ||
        work.events.some((e) => !record.seen.includes(e)))
        ? 0
        : record.noProgress,
    progressChanged: !current || after !== run.before,
    finalState: final ? final.state : "working",
    failure:
      forcedDrain || cancelled
        ? "cli"
        : run.traceIOFailed
          ? "trace"
          : run.timedOut
            ? "timeout"
            : code !== 0
              ? "cli"
              : !final
                ? "invalid"
                : null,
    operatorHeld: state.instanceHeld === true || state.held.includes(work.lane),
    pendingEventIds: [],
    seenEventIds: [],
    explicitWait:
      awaitsReply(board, work, takenOverRequests(state)) ||
      board.tasks.some(
        (t) => t.id === work.task && t.live?.status?.state === "blocked",
      ),
  });
  if (
    adapter.capabilities.nativeTools === "disabled" &&
    isClean(run, verdict)
  ) {
    await recordFindings(ctx, run, verdict.final, after);
    return;
  }
  record.noProgress = wait.noProgress;
  record.waitingForEvent = wait.disposition === "waiting";
  record.progress = after;
  // An operator's cancel and a reached budget are not failures.
  const failed =
    forcedDrain ||
    (!cancelled &&
      !verdict.budgetReached &&
      (run.timedOut ||
        run.traceIOFailed ||
        verdict.deniedReady ||
        code !== 0 ||
        !final));
  const exit = describeExit({
    code,
    signal: exitSignal,
    launchError: run.launchError,
  });
  const kept = failed ? await keepErrorOutput(ctx, run, exit) : "none";
  const reason = pauseReason(
    run,
    verdict,
    { group, exit, silent: kept === "none" },
    wait.reason,
  );
  if (isClean(run, verdict)) {
    record.finalState = verdict.final.state;
    markSeen(record, work, run.board);
  }
  const kind = pauseKind(verdict, reason !== null, wait.reason);
  if (kind === "decision" && !record.pauseId) record.pauseId = randomUUID();
  returnNotes(state, record);
  record.summary = final ? final.summary : "";
  transition(state, record, reason ? "paused" : "idle", kind);
  record.reason = reason
    ? `${reason}${kept === "kept" ? `; see ${record.failureLog} in the control directory` : kept === "lost" ? "; its error output could not be kept" : ""}`
    : final
      ? final.summary.slice(0, 500)
      : "Turn complete";
  await trace.finish(
    reason ? "paused" : "finished",
    final ? final.state : null,
    {
      // Run failures trace as errors; decision/operator/budget pauses and cancels are not failures.
      failure:
        !!reason &&
        !verdict.budgetReached &&
        (!cancelled || forcedDrain) &&
        (record.pauseKind === "failure" || record.pauseKind === "no-progress"),
      outcome: outcomeOf(run, verdict),
    },
  );
  logFinished(run);
  await save(ctx);
  await rotateLogs(run.logs);
}

/** A reviewer without tools only advises: a person decides on its findings. */
async function recordFindings(
  ctx: Supervisor,
  run: Run,
  final: FinalResult,
  progressed: string,
) {
  const { record, trace, work } = run;
  record.finalState = final.state;
  record.summary = final.summary;
  markSeen(record, work, run.board);
  record.noProgress = 0;
  record.waitingForEvent = false;
  record.progress = progressed;
  record.pauseId ??= randomUUID();
  transition(ctx.state, record, "paused", "decision");
  record.reason = `Advisory output recorded; operator review required. Approve: you take the findings over and this review is not run again. Deny: it runs once more with your note. Findings: ${final.summary.slice(0, 500)}`;
  await trace.finish("finished", final.state, { outcome: "decision" });
  logFinished(run);
  await save(ctx);
  await rotateLogs(run.logs);
}

/** The outcome could not be recorded: pause the lane and say why. */
export async function settleFault(ctx: Supervisor, run: Run, error: unknown) {
  const { record, trace, work } = run;
  // The operator needs the cause; it is not kept in the state.
  console.error(
    `crewplane: result handling failed for ${work.lane}: ${String(error instanceof Error ? error.message : error).slice(0, 500)}`,
  );
  recordCost(ctx, run, false);
  transition(ctx.state, record, "paused", "failure");
  returnNotes(ctx.state, record);
  delete record.cancelRequested;
  delete record.cancelledRun;
  record.reason =
    error instanceof GroupStuck
      ? `The agent's processes did not end${record.processGroupId ? ` (process group ${record.processGroupId})` : ""}. End them, then retry and confirm the cleanup`
      : "Result handling failed; inspect controlled result and storage before retry";
  record.finishedAt = new Date().toISOString();
  if (!record.failureLog)
    await keepErrorOutput(ctx, run, "result handling failed");
  // Retain unverified group identity; retry must not overlap it.
  await trace
    .finish("paused", null, { failure: true, outcome: "failed" })
    .catch(() => {});
  await save(ctx);
}

/** Keep the newest logs; rotation happens after completion is persisted, so it is best-effort. */
async function rotateLogs(logs: string) {
  try {
    const old = (await readdir(logs)).sort();
    for (const name of old.slice(0, -40))
      await unlink(join(logs, name)).catch(() => {});
  } catch {
    /* completion is already durable */
  }
}
