import { type ChildProcess, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import type { RecordState, Work } from "../../contracts.ts";
import { harnessEnvironment } from "../../environment.ts";
import { durableMkdir } from "../../io.ts";
import type { HarnessAdapter } from "../../ports.ts";
import {
  type OwnedRun,
  processIdentity,
  recordOwnedRun,
} from "../../run-ownership.ts";
import { openSessionCost } from "../cost-totals.ts";
import { credentialValues, ErrorOutput } from "../failure-log.ts";
import { configuredModel, type HarnessStream } from "../harness.ts";
import type { Board, Supervisor } from "./context.ts";
import { keepNotes } from "./notes.ts";
import { type PreparedRun, piSessions, prepare } from "./prepare.ts";
import { signalGroup } from "./processes.ts";
import type { Run, TraceStore } from "./run.ts";
import { save, transition } from "./state.ts";
import { supervise } from "./supervise.ts";

/** Marks the record as running its next turn; the outcome of the last is gone. */
function startTurn(
  { state }: Supervisor,
  record: RecordState,
  work: Work,
  cwd: string,
) {
  record.cwd = cwd;
  openSessionCost(record);
  delete record.permissionDenials;
  delete record.permissionDenialsKnown;
  delete record.reportedCostUsd;
  delete record.costKnown;
  transition(state, record, "running");
  delete record.cancelRequested;
  delete record.pauseId;
  record.reason = work.reason;
  const startedAt = new Date().toISOString();
  record.startedAt = startedAt;
  record.runs = record.runs.filter((t) => Date.now() - t < 3600000);
  record.runs.push(Date.now());
  delete record.finalState;
  delete record.finishedAt;
  delete record.exitCode;
  delete record.exitSignal;
  delete record.failureLog;
  state.records[work.key] = record;
  return startedAt;
}

/** Starts the harness in its own process group, with a private file mask. */
function spawnHarness(
  invocation: ReturnType<HarnessAdapter["invoke"]>,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  // Native session files inherit a private mask; restore before yielding.
  const previousMask = process.umask(0o077);
  try {
    return spawn(invocation.binary, invocation.args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  } finally {
    process.umask(previousMask);
  }
}

/** What startup prepared for every launch. */
export interface LaunchPad {
  readonly traces: TraceStore;
  /** The file with the result schema handed to the harness. */
  readonly schema: string;
  /** The board at startup: its messages are history, not new work. */
  readonly initial: Board;
}

/**
 * Starts one piece of work, or records on its lane why it could not. Returns
 * false when a stop signal arrived first and nothing more may start; throws
 * when the supervisor can no longer keep its records.
 */
export async function launch(
  ctx: Supervisor,
  { traces, schema, initial }: LaunchPad,
  board: Board,
  work: Work,
): Promise<boolean> {
  const prepared = await prepare(ctx, schema, initial, board, work);
  if (!prepared) return true;
  // The preparation runs git synchronously: let a pending stop signal in, then
  // honour it while nothing is recorded or started for this work.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (ctx.signal.aborted) return false;
  await start(ctx, traces, prepared);
  return true;
}

async function start(
  ctx: Supervisor,
  traces: TraceStore,
  prepared: PreparedRun,
) {
  const { state, directory } = ctx;
  const { adapter, cwd, invocation, logs, notes, otherNotes, output } =
    prepared;
  const { record, runId, work } = prepared;
  const launchedAt = startTurn(ctx, record, work, cwd);
  await durableMkdir(logs, { root: directory });
  await writeFile(output, "", { flag: "wx", mode: 0o600 });
  record.runId = runId;
  let trace: Run["trace"];
  try {
    trace = await traces.begin({
      runId,
      lane: work.lane,
      task: work.task,
      harness: adapter.id,
    });
  } catch {
    transition(state, record, "paused", "failure");
    delete record.runId;
    record.reason =
      "Operational trace storage unavailable; inspect private disk";
    record.finishedAt = new Date().toISOString();
    await save(ctx);
    return;
  }
  if (record.sessionId) trace.session(record.sessionId);
  const lane = ctx.config.lanes[work.lane];
  const childEnvironment = harnessEnvironment(adapter.id, {
    passEnv: lane?.passEnv,
    provider:
      adapter.id === "pi"
        ? lane?.piModel?.provider
        : lane?.model?.split("/")[0],
  });
  const errorOutput = new ErrorOutput(credentialValues(childEnvironment));
  const owned: OwnedRun = {
    version: 1,
    runId,
    lane: work.lane,
    task: work.task,
    pid: null,
    identity: null,
    launchedAt,
  };
  let child: ChildProcess;
  try {
    await trace.emit({ kind: "started" });
    if (adapter.sessionDirectory)
      await durableMkdir(piSessions(directory), { root: directory });
    await save(ctx); // Write-ahead ownership before a detached process exists.
    recordOwnedRun(directory, owned);
    child = spawnHarness(invocation, cwd, {
      ...childEnvironment,
      // Board only: the control directory is never given to a child.
      CREWPLANE_COORD_DIR: ctx.store,
      CREWPLANE_HEADLESS_LANE: work.lane,
      CREWPLANE_RUN_ID: runId,
    });
  } catch (error) {
    transition(state, record, "paused", "failure");
    record.reason =
      "Native launch preparation failed; inspect storage and retry";
    record.finishedAt = new Date().toISOString();
    // The next start settles a trace left open; the cause must not be lost.
    await trace
      .finish("paused", null, { failure: true, outcome: "failed" })
      .catch(() => {});
    throw error;
  }
  // From here to the save below nothing is awaited: the process, its identity,
  // its listeners and the notes it was given are recorded as one step.
  if (child.pid !== undefined) {
    record.pid = child.pid;
    record.processGroupId = child.pid;
    try {
      recordOwnedRun(directory, {
        ...owned,
        pid: child.pid,
        identity: processIdentity(child.pid),
      });
    } catch {
      // The write-ahead record stands, and the state saved below names
      // the PID; if that fails too, the run is ended.
    }
  }
  ctx.children.set(work.key, child);
  // A child that never started (no pid) has not received anything.
  if (child.pid !== undefined && notes.length) {
    record.deliveredNotes = notes;
    keepNotes(state, work.lane, otherNotes);
  }
  const stream: HarnessStream = {
    expectedCwd: cwd,
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(invocation.expectedSessionId
      ? { expectedSessionId: invocation.expectedSessionId }
      : {}),
    inputTokens: 0,
    outputTokens: 0,
    settled: false,
    invalid: false,
  };
  supervise(ctx, {
    ...prepared,
    child,
    configuredModel: configuredModel(lane),
    trace,
    stream,
    errorOutput,
    traceIOFailed: false,
    timedOut: false,
    closed: false,
    launchError: null,
  });
  try {
    await save(ctx);
  } catch (error) {
    signalGroup(record, "SIGKILL");
    throw error;
  }
  child.stdin?.end(prepared.promptText);
  console.log(
    JSON.stringify({
      lane: work.lane,
      event: "started",
      task: work.task,
      pid: record.pid,
    }),
  );
  await save(ctx);
}
