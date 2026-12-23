import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { snapshot } from "../board.ts";
import type { Config, Lane, RecordState, State, Work } from "../contracts.ts";
import { bindControl, ensureControlDirectory } from "../control.ts";
import { durableMkdir, publishJson } from "../io.ts";
import { probeProcess } from "../liveness.ts";
import { invalidPrivateState, readPrivateJson } from "../private-json.ts";
import { coordinatorOf } from "../project.ts";
import {
  assertNoUnsupervisedRuns,
  findUnsupervisedRuns,
  forgetOwnedRun,
  type OwnedRun,
} from "../run-ownership.ts";
import { registerSupervisor } from "../update.ts";
import { evaluateSchedulingReload } from "./config-reload.ts";
import { createHistoryWriter } from "./control-history.ts";
import { validState } from "./control-policy.ts";
import { pruneFailureLogs } from "./failure-log.ts";
import { assertSwitch } from "./harness.ts";
import { createTraceStore } from "./operational-traces.ts";
import {
  evaluateOrchestration,
  type SchedulingError,
} from "./orchestration.ts";
import { loadedScheduling } from "./scheduling.ts";
import {
  isStale,
  readCommands,
  serveCommands,
  settleCommand,
} from "./supervisor/commands.ts";
import { validateConfig } from "./supervisor/config.ts";
import type { Board, ServeOptions, Supervisor } from "./supervisor/context.ts";
import { causeOf } from "./supervisor/git.ts";
import { recordStart, recordStop } from "./supervisor/intent.ts";
import { launch } from "./supervisor/launch.ts";
import { keepNotes, returnNotes, undeliverable } from "./supervisor/notes.ts";
import {
  cancelRuns,
  cancelTargets,
  groupTarget,
} from "./supervisor/processes.ts";
import {
  compactHistory,
  emptyState,
  save,
  transition,
} from "./supervisor/state.ts";
import { acquire } from "./watch.ts";

export type { Config, Lane, RecordState, State, Work } from "../contracts.ts";
export { validateConfig } from "./supervisor/config.ts";
export { gitLocation } from "./supervisor/git.ts";
export { command } from "./supervisor/prepare.ts";
export { progress } from "./supervisor/progress.ts";
export { boundedNotes } from "./supervisor/prompt.ts";
export { compactHistory, emptyState } from "./supervisor/state.ts";

const atomic = publishJson;
export function plan(
  board: Board,
  state: State,
  config: Config,
  now = Date.now(),
): Work[] {
  return evaluateOrchestration(board, state, config, now).work;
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
  const release = await acquire(directory);
  // Announce supervision so the per-user updater never replaces this binary.
  const unregister = await registerSupervisor(process.env, {
    store,
    control: directory,
  });
  const statePath = join(directory, "state.json");
  let state: State;
  /** Runs of earlier supervisors that are proven to be over. */
  let endedRuns: OwnedRun[] = [];
  let lost = false;
  try {
    const stored = readPrivateJson(statePath);
    if (stored.kind === "value" && validState(stored.value))
      state = stored.value;
    else if (stored.kind === "absent") {
      state = emptyState();
      // `desired.json` is written by every start, so without a state the holds,
      // pauses and budgets it kept are lost: start nothing until a person says so.
      if (existsSync(join(directory, "desired.json"))) {
        state.instanceHeld = true;
        lost = true;
      }
    } else if (stored.kind === "value")
      throw new Error(
        `Invalid supervisor state: ${statePath} is JSON but not a usable state; inspect before starting. \`crewplane recover\` explains how to go on without it`,
      );
    else throw new Error(invalidPrivateState(statePath));
    // Before anything is written: a refused start changes nothing.
    const earlier = findUnsupervisedRuns(
      directory,
      Object.values(state.records),
      probe,
    );
    assertNoUnsupervisedRuns(earlier);
    endedRuns = earlier.gone;
    if (lost)
      console.error(
        "crewplane: the supervisor state of an earlier start is missing, so its holds, pauses and run counts are lost. Every agent is held; inspect the worktrees, then run `crewplane resume --all true`",
      );
    state.version = 2;
    for (const record of Object.values(state.records))
      if (record.pauseKind === "decision" && !record.pauseId)
        record.pauseId = randomUUID();
  } catch (error) {
    await unregister();
    await release();
    throw error;
  }
  // Best-effort, derived copy of the control log for paging back (see
  // control-history.ts). Never throws; a failure is counted into the state.
  const history = createHistoryWriter(directory, options.controlHistory);
  await history.start(state.controlLog ?? [], state.controlSeq ?? 0);
  const commandsDir = join(directory, "commands");
  const ctx: Supervisor = {
    directory,
    store,
    statePath,
    commandsDir,
    signal,
    startedAt,
    options,
    probe,
    readBoard,
    history,
    state,
    config,
    previousGeneration: undefined,
    rescan: true,
    saving: Promise.resolve(),
    children: new Map(),
    settling: new Map(),
    cancelTimers: new Map(),
  };
  const { children, settling } = ctx;
  /**
   * After a fault nothing new starts, but live runs may continue for up to
   * their time budget, so the operator must still be able to end them. Storage
   * may be the fault: act first, record what can be recorded. Every other
   * command is left for the next supervisor.
   */
  const drainAfterFault = async () => {
    let stopRecorded = false;
    while (children.size) {
      if (signal.aborted && !stopRecorded)
        stopRecorded = await recordStop(
          directory,
          new Date().toISOString(),
        ).then(
          () => true,
          () => false,
        );
      for (const { file, value: c } of await readCommands(ctx).catch(
        () => [],
      )) {
        if (isStale(ctx, c)) continue;
        const at = c.at ?? new Date().toISOString();
        if (c.action === "cancel") {
          const count = cancelRuns(ctx, cancelTargets(c));
          await settleCommand(
            ctx,
            file,
            c,
            count ? "applied" : "refused",
            count ? "CANCEL_REQUESTED" : "RUN_NOT_ACTIVE",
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
  };
  try {
    const traces = await createTraceStore(join(store, "operational-traces"));
    const latest = new Map<Lane, RecordState>();
    for (const r of Object.values(state.records).sort((a, b) =>
      (a.startedAt ?? "").localeCompare(b.startedAt ?? ""),
    ))
      latest.set(r.lane, r);
    for (const [lane, prior] of latest) {
      const configured = ctx.config.lanes[lane];
      if (configured) assertSwitch(configured, prior, state.running);
    }
    for (const record of Object.values(state.records)) {
      returnNotes(state, record);
      if (record.status !== "running" && !record.pid && !record.processGroupId)
        continue;
      if (!record.pid) {
        transition(state, record, "paused", "failure");
        record.reason =
          "Prior run has no child identity; inspect and retry explicitly";
        continue;
      }
      // Proven gone before the state was adopted (assertNoUnsupervisedRuns).
      delete record.pid;
      delete record.processGroupId;
      transition(state, record, "paused", "failure");
      record.reason =
        "Prior run interrupted; inspect worktree and retry explicitly";
    }
    await traces.reconcile([]);
    state.scheduling = loadedScheduling(ctx.config);
    await recordStart(directory, "start", new Date().toISOString());
    ctx.previousGeneration = state.generation;
    state.generation = randomUUID();
    state.running = true;
    state.pid = process.pid;
    // Recorded so a mismatched CLI can name the release that reads the queue.
    state.supervisorVersion = pkg.version;
    state.draining = false;
    await save(ctx); // Publish the active generation before slow startup projections.
    for (const run of endedRuns) await forgetOwnedRun(directory, run.runId);
    await durableMkdir(commandsDir, { root: directory });
    await pruneFailureLogs(directory);
    let logsPrunedAt = Date.now();
    const schema = join(directory, "result-schema.json");
    await atomic(schema, {
      type: "object",
      properties: {
        state: {
          type: "string",
          enum: ["working", "waiting", "ready", "needs_operator"],
        },
        summary: { type: "string", maxLength: 2000 },
      },
      required: ["state", "summary"],
      additionalProperties: false,
    });
    // Ignore old, already-serviced history on first startup. Pending tasks/reviews bootstrap separately.
    const initial = await readBoard(ctx.config.root);

    await save(ctx);
    options.onStarted?.();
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
      // Re-verify retained process identities of runs this supervisor no longer owns.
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
      // Retry any history append that failed earlier (no I/O when current).
      await history.sync(state.controlLog ?? []);
      await serveCommands(ctx);
      if (!state.draining) {
        let candidate: unknown = null;
        try {
          candidate = JSON.parse(
            await readFile(join(directory, "config.json"), "utf8"),
          );
        } catch {
          /* invalid or incomplete replacement keeps last known good */
        }
        const decision = evaluateSchedulingReload(
          ctx.config,
          candidate,
          (value) => validateConfig(value as Config),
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
      if (!state.draining && (ctx.rescan || performance.now() >= nextScan)) {
        ctx.rescan = false;
        // Half a tick of slack: a timer firing early must not cost a whole one.
        nextScan = performance.now() + ctx.config.intervalSeconds * 1000 - 500;
        let board: Board;
        try {
          board = await readBoard(ctx.config.root);
          boardProblem = "";
        } catch (error) {
          // Never let a stale queue read as current: withhold it and record why.
          const detail = causeOf(error);
          delete state.queue;
          state.planning = null;
          state.schedulingError = {
            code: "BOARD_UNREADABLE",
            at: new Date().toISOString(),
            detail,
          };
          if (detail !== boardProblem)
            console.error(
              `Board unavailable; retrying without launching lanes: ${detail}`,
            );
          boardProblem = detail;
          ctx.rescan = true;
          await save(ctx);
          await tick();
          continue;
        }
        compactHistory(
          state,
          new Set(
            board.tasks
              .filter((t) => t.live && !t.live.accepted)
              .map((t) => t.id),
          ),
        );
        for (const [lane, notes] of Object.entries(state.notices)) {
          const kept = (notes ?? []).filter(
            (note) => !undeliverable(note, lane, board, ctx.config),
          );
          if (!notes || kept.length === notes.length) continue;
          console.error(
            `Dropped ${notes.length - kept.length} operator note(s) for ${lane}: the task was accepted or reassigned before a run could deliver them`,
          );
          keepNotes(state, lane, kept);
        }
        let evaluation: ReturnType<typeof evaluateOrchestration>;
        try {
          evaluation = evaluateOrchestration(board, state, ctx.config);
        } catch (error) {
          // Never let a stale queue read as current: withhold it and record why.
          delete state.queue;
          state.planning = null;
          const failure: SchedulingError = {
            code: (error as Error).message.slice(0, 100),
            at: new Date().toISOString(),
          };
          state.schedulingError = failure;
          console.error(
            `Scheduling evaluation failed (${failure.code}); retrying without launching lanes`,
          );
          await save(ctx);
          await tick();
          continue;
        }
        state.queue = evaluation.queue;
        state.planning = evaluation.planning;
        state.schedulingError = evaluation.invalidSchedulingTaskIds.length
          ? {
              code: "INVALID_TASK_SCHEDULING",
              taskIds: evaluation.invalidSchedulingTaskIds.slice(0, 20),
              at: new Date().toISOString(),
            }
          : null;
        if (evaluation.invalidSchedulingTaskIds.length)
          console.error(
            `Task(s) not scheduled because their scheduling metadata or reported status is invalid; the others continue: ${evaluation.invalidSchedulingTaskIds.slice(0, 20).join(", ")}`,
          );
        const pendingTimes = board.unanswered
          .filter((m) => m.to === coordinatorOf(ctx.config))
          .map((m) => Date.parse(m.at))
          .filter(Number.isFinite);
        const queuedAt = state.noticeQueuedAt?.[coordinatorOf(ctx.config)];
        if (queuedAt) pendingTimes.push(Date.parse(queuedAt));
        const planningIdle =
          !!evaluation.planning &&
          !board.tasks.some((t) => t.live && !t.live.accepted) &&
          !state.held.includes(coordinatorOf(ctx.config)) &&
          !!ctx.config.lanes[coordinatorOf(ctx.config)]?.enabled;
        const ready = oldestReady(board, state);
        state.attention = {
          oldestUnhandledAt: pendingTimes.length
            ? Math.min(...pendingTimes)
            : null,
          planningSince: planningIdle
            ? (state.attention?.planningSince ?? Date.now())
            : null,
          backlog: evaluation.planning?.taskIds.length ?? 0,
          oldestReadyAt: ready?.at ?? null,
          ...(ready ? { oldestReadyTask: ready.task } : {}),
        };
        for (const work of state.instanceHeld ? [] : evaluation.work) {
          if (signal.aborted) break;
          if (children.size >= ctx.config.maxParallel) break;
          if (
            [...children.keys()].some(
              (k) => state.records[k]?.lane === work.lane,
            )
          )
            continue;
          if (!(await launch(ctx, { traces, schema, initial }, board, work)))
            break;
        }
      }
      await save(ctx);
      if (state.draining && !children.size) break;
      await tick();
    }
  } catch (error) {
    state.draining = true;
    console.error(
      "Supervisor fault; draining owned runs before releasing ownership",
    );
    await drainAfterFault();
    throw error;
  } finally {
    await Promise.allSettled([...settling.values()]);
    state.running = false;
    state.draining = true;
    let persisted = false;
    for (let attempt = 0; attempt < 3 && !persisted; attempt++) {
      try {
        await save(ctx);
        persisted = true;
      } catch {
        /* bounded recovery */
      }
    }
    if (!persisted)
      // biome-ignore lint/correctness/noUnsafeFinally: persistence failure must retain exclusive ownership.
      throw new Error(
        "Final state persistence failed; ownership lease retained for inspection",
      );
    await unregister();
    // An abandoned (timed-out) history append must not outlive the lease; the
    // wait is bounded and never blocks shutdown beyond it.
    await history.settled();
    await release();
  }
}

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

/** The task that has been reported ready the longest without any run on it. */
function oldestReady(board: Board, state: State) {
  let oldest: { task: string; at: number } | null = null;
  for (const t of board.tasks) {
    if (!t.live || t.live.accepted || t.live.status?.state !== "ready")
      continue;
    const readyAt = Date.parse(t.live.status.at ?? "");
    if (!Number.isFinite(readyAt)) continue;
    const at = Math.max(
      readyAt,
      ...Object.values(state.records)
        .filter((r) => r.task === t.id)
        .flatMap((r) => [r.startedAt, r.finishedAt])
        .filter((v): v is string => !!v)
        .map(Date.parse)
        .filter(Number.isFinite),
    );
    if (!oldest || at < oldest.at) oldest = { task: t.id, at };
  }
  return oldest;
}
