import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { adapters } from "../adapters.ts";
import { snapshot } from "../board.ts";
import type {
  Config,
  ControlLogEntry,
  Lane,
  RecordState,
  State,
  Work,
} from "../contracts.ts";
import { bindControl, ensureControlDirectory } from "../control.ts";
import { harnessEnvironment } from "../environment.ts";
import { durableMkdir, publishJson } from "../io.ts";
import { probeProcess } from "../liveness.ts";
import { invalidPrivateState, readPrivateJson } from "../private-json.ts";
import { coordinatorOf } from "../project.ts";
import {
  assertNoUnsupervisedRuns,
  findUnsupervisedRuns,
  forgetOwnedRun,
  type OwnedRun,
  processIdentity,
  recordOwnedRun,
} from "../run-ownership.ts";
import { registerSupervisor } from "../update.ts";
import { evaluateSchedulingReload } from "./config-reload.ts";
import { createHistoryWriter } from "./control-history.ts";
import {
  control,
  maxNotes,
  noteAppliesTo,
  operatorNote,
  recordOutcome,
  recoveryTarget,
  validState,
} from "./control-policy.ts";
import {
  credentialValues,
  describeExit,
  ErrorOutput,
  pruneFailureLogs,
  writeFailureLog,
} from "./failure-log.ts";
import {
  addTokens,
  assertSwitch,
  type HarnessStream,
  harnessName,
  isAdvisoryRun,
  validFinal,
} from "./harness.ts";
import {
  createTraceStore,
  nativeTrace,
  type TraceInput,
} from "./operational-traces.ts";
import {
  evaluateOrchestration,
  type SchedulingError,
} from "./orchestration.ts";
import { loadedScheduling } from "./scheduling.ts";
import { workdir } from "./supervisor/checkout.ts";
import { validateConfig } from "./supervisor/config.ts";
import type { Board, ServeOptions, Supervisor } from "./supervisor/context.ts";
import { causeOf, gitLocation } from "./supervisor/git.ts";
import {
  boundNotes,
  fromOperator,
  keepNotes,
  returnNotes,
  undeliverable,
} from "./supervisor/notes.ts";
import {
  cancelRuns,
  clearCancelTimer,
  groupTarget,
  signalGroup,
} from "./supervisor/processes.ts";
import { progress } from "./supervisor/progress.ts";
import { boundedNotes, prompt } from "./supervisor/prompt.ts";
import {
  bumpLane,
  compactHistory,
  emptyState,
  save,
  transition,
  unverified,
} from "./supervisor/state.ts";
import {
  awaitsReply,
  evaluateTurnWait,
  takenOverRequests,
} from "./wait-policy.ts";
import { acquire } from "./watch.ts";
import { isWatchdogNote } from "./watchdog/policy.ts";

export type { Config, Lane, RecordState, State, Work } from "../contracts.ts";
export { validateConfig } from "./supervisor/config.ts";
export { gitLocation } from "./supervisor/git.ts";
export { progress } from "./supervisor/progress.ts";
export { boundedNotes } from "./supervisor/prompt.ts";
export { compactHistory, emptyState } from "./supervisor/state.ts";

async function read<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}
const atomic = publishJson;
export function plan(
  board: Board,
  state: State,
  config: Config,
  now = Date.now(),
): Work[] {
  return evaluateOrchestration(board, state, config, now).work;
}

export function command(
  config: Config,
  record: RecordState,
  schema: string,
  output: string,
  piSessionDirectory?: string,
) {
  return adapters[harnessName(config.lanes[record.lane])].invoke(
    { ...config, ...(piSessionDirectory ? { piSessionDirectory } : {}) },
    config.lanes[record.lane] ?? {},
    record,
    schema,
    output,
  );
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
  /** Commands not consumed yet, oldest first. */
  const readCommands = async () => {
    const queuedFiles = (await readdir(commandsDir)).filter((f) =>
      /^[a-f0-9-]{36}\.json$/.test(f),
    );
    // A command file whose id is already recorded was consumed: a writer
    // that raced the unlink (an exclusive create after consumption) must
    // not leave a file that is never read again. Also covers a crash
    // between recording the id and removing the file.
    const consumed = new Set(state.commands);
    for (const f of queuedFiles)
      if (consumed.has(f)) await unlink(join(commandsDir, f)).catch(() => {});
    const pending = await Promise.all(
      queuedFiles
        .filter((f) => !consumed.has(f))
        .map(async (file) => ({
          file,
          value: await read<unknown>(join(commandsDir, file), null)
            .then(control)
            .catch(() => ({ action: "invalid" }) as ReturnType<typeof control>),
        })),
    );
    return pending.sort(
      (a, b) =>
        (a.value.at ?? "").localeCompare(b.value.at ?? "") ||
        a.file.localeCompare(b.file),
    );
  };
  const isStale = (c: ReturnType<typeof control>) => {
    if (c.action === "pause") return false;
    const currentGeneration = c.generation
      ? c.generation === state.generation
      : c.at
        ? c.at >= startedAt
        : c.v === 1 && ["nudge", "stop", "rollout"].includes(c.action);
    const previousGenCommand =
      !!c.generation &&
      c.generation === ctx.previousGeneration &&
      !!c.at &&
      c.at >= startedAt;
    return !(currentGeneration || previousGenCommand);
  };
  const recordStop = (at: string) =>
    atomic(join(directory, "desired.json"), {
      version: 1,
      desiredRunning: false,
      reason: "intentional-stop",
      at,
    });
  const cancelTargets =
    (c: ReturnType<typeof control>) => (record: RecordState) =>
      !!c.all || (c.lane === record.lane && c.run === record.runId);
  /** Persists the command's one outcome and only then consumes its file. */
  const settleCommand = async (
    file: string,
    c: ReturnType<typeof control>,
    outcome: ControlLogEntry["outcome"],
    code: string,
    at: string,
  ) => {
    recordOutcome(state, file, c, outcome, code, at);
    await save(ctx);
    // The outcome is persisted; copy it to the history file (best effort,
    // never throws) and only then consume the command.
    await history.sync(state.controlLog ?? []);
    await unlink(join(commandsDir, file)).catch(() => {});
  };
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
        stopRecorded = await recordStop(new Date().toISOString()).then(
          () => true,
          () => false,
        );
      for (const { file, value: c } of await readCommands().catch(() => [])) {
        if (isStale(c)) continue;
        const at = c.at ?? new Date().toISOString();
        if (c.action === "cancel") {
          const count = cancelRuns(ctx, cancelTargets(c));
          await settleCommand(
            file,
            c,
            count ? "applied" : "refused",
            count ? "CANCEL_REQUESTED" : "RUN_NOT_ACTIVE",
            at,
          ).catch(() => {});
        } else if (c.action === "stop") {
          if (c.cancelActive) cancelRuns(ctx, () => true);
          await recordStop(at)
            .then(() =>
              settleCommand(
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
    await atomic(join(directory, "desired.json"), {
      version: 1,
      desiredRunning: true,
      reason: "start",
      at: new Date().toISOString(),
    });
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
        await recordStop(new Date().toISOString());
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
      for (const { file, value: c } of await readCommands()) {
        const at = c.at ?? new Date().toISOString();
        const lane = c.lane;
        const laneRecords = lane
          ? Object.values(state.records).filter((r) => r.lane === lane)
          : [];
        const laneKnown =
          !!lane &&
          (Object.hasOwn(ctx.config.lanes, lane) ||
            laneRecords.length > 0 ||
            state.held.includes(lane));
        const revision = (name: string) => state.laneRev?.[name as Lane] ?? 0;
        const queueNote = (text: string, task?: string, to = lane) => {
          if (!to) return;
          state.noticeQueuedAt ??= {};
          state.noticeQueuedAt[to] ??= at;
          boundNotes(state, to, [
            ...(state.notices[to] ?? []),
            operatorNote(text, task),
          ]);
        };
        let outcome: ControlLogEntry["outcome"] = "invalid";
        let code = "INVALID";
        if (isStale(c)) {
          outcome = "stale";
          code = "STALE_GENERATION";
        } else if (
          c.expectRev !== undefined &&
          lane &&
          c.expectRev !== revision(lane)
        ) {
          outcome = "stale";
          code = "STALE_REVISION";
        } else if (c.action === "pause") {
          if (c.all) {
            state.instanceHeld = true;
            outcome = "applied";
            code = "HELD";
          } else if (lane && laneKnown) {
            if (state.held.includes(lane)) {
              outcome = "noop";
              code = "ALREADY_HELD";
            } else {
              state.held.push(lane);
              bumpLane(state, lane);
              outcome = "applied";
              code = "HELD";
            }
          } else code = "UNKNOWN_TARGET";
        } else if (c.action === "resume") {
          if (c.all) {
            state.instanceHeld = false;
            for (const record of Object.values(state.records))
              if (
                record.pauseKind === "operator" ||
                record.reason === "Operator hold"
              ) {
                const changed = transition(state, record, "idle", null, false);
                record.noProgress = 0;
                if (changed) bumpLane(state, record.lane);
              }
            outcome = "applied";
            code = "RELEASED";
          } else if (lane && laneKnown) {
            const wasHeld = state.held.includes(lane);
            state.held = state.held.filter((l) => l !== lane);
            let moved = wasHeld;
            for (const record of laneRecords)
              if (
                record.pauseKind === "operator" ||
                record.reason === "Operator hold"
              ) {
                if (transition(state, record, "idle", null, false))
                  moved = true;
                record.noProgress = 0;
              }
            if (moved) bumpLane(state, lane);
            outcome = wasHeld || laneRecords.length ? "applied" : "noop";
            code = "RELEASED";
          } else code = "UNKNOWN_TARGET";
        } else if (c.action === "stop") {
          await recordStop(at);
          state.draining = true;
          if (c.cancelActive === true) cancelRuns(ctx, () => true);
          outcome = "applied";
          code = c.cancelActive === true ? "STOP_CANCEL" : "DRAINING";
        } else if (c.action === "rollout") {
          const desired = await read<{ desiredRunning?: boolean }>(
            join(directory, "desired.json"),
            {},
          );
          if (desired.desiredRunning === false) {
            outcome = "refused";
            code = "STOP_WINS";
          } else {
            await atomic(join(directory, "desired.json"), {
              version: 1,
              desiredRunning: true,
              reason: "authorized-rollout",
              at,
            });
            state.draining = true;
            outcome = "applied";
            code = "ROLLOUT";
          }
        } else if (c.action === "cancel") {
          const count = cancelRuns(ctx, cancelTargets(c));
          outcome = count ? "applied" : "refused";
          code = count ? "CANCEL_REQUESTED" : "RUN_NOT_ACTIVE";
        } else if (c.action === "retry") {
          if (!lane || !laneKnown) code = "UNKNOWN_TARGET";
          else if (state.instanceHeld || state.held.includes(lane))
            code = "HELD";
          else if (c.expectRev !== undefined && c.expectRev !== revision(lane))
            code = "STALE_REVISION";
          else if (c.newSession === true && c.task) {
            const targetRecord = recoveryTarget(
              laneRecords.filter((r) => r.task === c.task),
              c,
              [
                (r) => r.status !== "idle" || unverified(r),
                (r) => !!r.sessionId,
              ],
            );
            const configured = ctx.config.lanes[lane];
            if (typeof targetRecord === "string") code = targetRecord;
            else if (
              targetRecord.status === "running" ||
              targetRecord.pid ||
              targetRecord.processGroupId
            )
              code = "LIVE_OWNERSHIP";
            else if (
              targetRecord.pauseKind === "decision" ||
              targetRecord.pauseKind === "operator"
            )
              code =
                targetRecord.pauseKind === "operator"
                  ? "HELD"
                  : "DECISION_NEEDS_RESOLVE";
            else if (
              laneRecords.some(
                (r) =>
                  r.pid ||
                  r.processGroupId ||
                  r.status === "running" ||
                  r.cleanupUnverified,
              )
            )
              code = "CLEANUP_UNVERIFIED";
            else if (!targetRecord.sessionId) code = "NOTHING_TO_RECOVER";
            else if (c.expectRun && targetRecord.runId !== c.expectRun)
              code = "STALE_RUN";
            else if (
              c.expectSession !== undefined &&
              c.expectSession !== targetRecord.sessionId
            )
              code = "STALE_REVISION";
            else if (
              !configured ||
              (targetRecord.harness ?? "codex") !== harnessName(configured) ||
              targetRecord.sessionEpoch !== configured.sessionEpoch
            )
              code = "STALE_REVISION";
            else {
              targetRecord.lastSessionReset = {
                at,
                previousSessionId: targetRecord.sessionId,
                note: (c.text ?? "").slice(0, 32768),
              };
              delete targetRecord.sessionId;
              transition(state, targetRecord, "idle", null, false);
              targetRecord.noProgress = 0;
              delete targetRecord.pauseId;
              targetRecord.reason = "Operator requested a fresh native session";
              bumpLane(state, lane);
              queueNote(c.text ?? "Fresh native session", c.task);
              outcome = "applied";
              code = "NEW_SESSION";
            }
          } else if (c.confirmCleanup === true) {
            const targetRecord = c.task
              ? recoveryTarget(
                  laneRecords.filter((r) => r.task === c.task),
                  c,
                  [unverified, (r) => r.status !== "idle"],
                )
              : undefined;
            const matches =
              typeof targetRecord === "object" ? [targetRecord] : laneRecords;
            if (typeof targetRecord === "string") code = targetRecord;
            else if (
              c.expectRun &&
              (!targetRecord || targetRecord.runId !== c.expectRun)
            )
              code = "STALE_RUN";
            else if (
              matches.some(
                (r) => r.status === "running" || r.pid || r.processGroupId,
              )
            )
              code = "LIVE_OWNERSHIP";
            else if (!matches.length) code = "NOTHING_TO_RECOVER";
            else {
              for (const record of matches) {
                delete record.cleanupUnverified;
                if (
                  record.status === "paused" &&
                  ["failure", "no-progress"].includes(record.pauseKind ?? "")
                ) {
                  transition(state, record, "idle", null, false);
                  record.noProgress = 0;
                  delete record.pauseId;
                }
              }
              bumpLane(state, lane);
              queueNote(c.text ?? "Cleanup acknowledged", c.task);
              outcome = "applied";
              code = "CLEANUP_ACKNOWLEDGED";
            }
          } else if (
            laneRecords.some(
              (r) =>
                r.pid ||
                r.processGroupId ||
                r.status === "running" ||
                r.cleanupUnverified,
            )
          )
            code = "CLEANUP_UNVERIFIED";
          else {
            const recoverable = laneRecords.filter(
              (record) =>
                record.status === "paused" &&
                (!record.pauseKind ||
                  ["failure", "no-progress"].includes(record.pauseKind)) &&
                (!c.task || record.task === c.task),
            );
            if (!recoverable.length) {
              outcome = "noop";
              code = "NOTHING_TO_RECOVER";
            } else {
              for (const record of recoverable) {
                transition(state, record, "idle", null, false);
                record.noProgress = 0;
                delete record.pauseId;
              }
              bumpLane(state, lane);
              queueNote(c.text ?? "Operator requested retry", c.task);
              outcome = "applied";
              code = "RETRY";
            }
          }
        } else if (c.action === "resolve") {
          const matches = laneRecords.filter(
            (r) => r.task === (c.task ?? null),
          );
          // One task can have several records; the pause id names the decision.
          const targetRecord = matches.find(
            (r) =>
              r.status === "paused" &&
              r.pauseKind === "decision" &&
              !!r.pauseId &&
              r.pauseId === c.pauseId,
          );
          if (!lane || !laneKnown || !matches.length) code = "UNKNOWN_TARGET";
          else if (!targetRecord) code = "DECISION_NEEDS_RESOLVE";
          else if (c.expectRev !== undefined && c.expectRev !== revision(lane))
            code = "STALE_REVISION";
          else {
            transition(state, targetRecord, "idle", null, false);
            targetRecord.noProgress = 0;
            delete targetRecord.pauseId;
            bumpLane(state, lane);
            outcome = "applied";
            if (c.resolution === "approve" && isAdvisoryRun(targetRecord)) {
              // The reviewer cannot act on an approval: its request is served.
              // Older releases understand waitingForEvent alone.
              const requestId = targetRecord.seen
                .find((event) => event.startsWith("review:"))
                ?.slice("review:".length);
              if (requestId && targetRecord.runId)
                targetRecord.takenOver = {
                  requestId,
                  runId: targetRecord.runId,
                };
              targetRecord.waitingForEvent = true;
              targetRecord.reason =
                "The operator took the findings over; this review runs again only after a new message or a nudge";
              queueNote(
                `The operator took over the findings of ${lane}'s no-tools review${c.task ? ` of ${c.task}` : ""}${requestId ? ` (request ${requestId})` : ""}. ${lane} will not answer that request: if it is still open, do not wait for a reply and decide the next step from the operator's note. The note: ${c.text ?? ""}`,
                c.task,
                coordinatorOf(ctx.config),
              );
              code = "FINDINGS_TAKEN_OVER";
            } else {
              queueNote(
                `${c.resolution === "approve" ? "Approved" : "Denied"}: ${c.text ?? ""}`,
                c.task,
              );
              code = c.resolution === "approve" ? "APPROVED" : "DENIED";
            }
          }
        } else if (
          c.action === "nudge" &&
          lane &&
          c.text !== undefined &&
          isWatchdogNote(c.text) &&
          state.notices[lane]?.includes(c.text)
        ) {
          outcome = "noop";
          code = "NOTICE_QUEUED";
        } else if (c.action === "nudge") {
          // Notes in flight count: they come back if their run fails.
          const waiting = laneRecords.reduce(
            (sum, r) => sum + (r.deliveredNotes?.length ?? 0),
            lane ? (state.notices[lane]?.length ?? 0) : 0,
          );
          if (!lane || !laneKnown) code = "UNKNOWN_TARGET";
          else if (waiting >= maxNotes) {
            outcome = "refused";
            code = "NOTES_FULL";
          } else {
            queueNote(c.text ?? "Operator nudge", c.task);
            outcome = "applied";
            code = "NOTICE_QUEUED";
          }
        }
        await settleCommand(file, c, outcome, code, at);
        if (outcome === "applied") ctx.rescan = true;
      }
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
          const prior = Object.values(state.records).find(
            (r) =>
              (r.pid || r.processGroupId || r.cleanupUnverified) &&
              (r.lane === work.lane ||
                (r.status !== "running" &&
                  work.task !== null &&
                  occupiedTaskScope(board, r.task, work.task))),
          );
          if (prior?.pid || prior?.processGroupId || prior?.cleanupUnverified) {
            transition(state, prior, "paused", "failure");
            prior.reason =
              "Prior process ownership unverified; inspect before retry";
            continue;
          }
          let cwd: string;
          try {
            cwd = await workdir(work, board, ctx.config);
          } catch (error) {
            const cause = causeOf(error);
            console.error(`Task checkout for ${work.lane} failed: ${cause}`);
            const failed: RecordState = {
              ...state.records[work.key],
              key: work.key,
              lane: work.lane,
              task: work.task,
              cwd: state.records[work.key]?.cwd ?? "",
              // Keeps the stored status so re-failing is not a change.
              status: state.records[work.key]?.status ?? "idle",
              // The cause comes first: lists show only the start of a reason.
              reason: `Task checkout failed: ${cause}. Inspect the worktree and its owner before retry`,
              seen: state.records[work.key]?.seen ?? [],
              runs: state.records[work.key]?.runs ?? [],
              noProgress: 0,
              inputTokens: state.records[work.key]?.inputTokens ?? 0,
              outputTokens: state.records[work.key]?.outputTokens ?? 0,
              finishedAt: new Date().toISOString(),
            };
            transition(state, failed, "paused", "failure");
            state.records[work.key] = failed;
            await save(ctx);
            continue;
          }
          const old = state.records[work.key];
          const record: RecordState = old ?? {
            key: work.key,
            lane: work.lane,
            task: work.task,
            cwd,
            status: "idle",
            reason: "",
            seen: [],
            ...messageCursor(
              initial.messages.filter((m) => {
                const deliveredAt = board.messages
                  .filter((message) =>
                    work.events.includes(`message:${message.id}`),
                  )
                  .map((message) => message.at)
                  .sort()
                  .at(0);
                return deliveredAt ? m.at < deliveredAt : true;
              }),
            ),
            runs: [],
            noProgress: 0,
            inputTokens: 0,
            outputTokens: 0,
            inputTokensKnown: false,
            outputTokensKnown: false,
          };
          if (old?.cwd && old.cwd !== cwd) {
            transition(state, record, "paused", "failure");
            record.reason =
              "Native session checkout changed; inspect before retry";
            await save(ctx);
            continue;
          }
          const laneHarness = harnessName(ctx.config.lanes[work.lane]);
          const sessionEpoch = ctx.config.lanes[work.lane]?.sessionEpoch;
          if (
            old?.sessionId &&
            ((old.harness ?? "codex") !== laneHarness ||
              old.sessionEpoch !== sessionEpoch)
          ) {
            transition(state, record, "paused", "failure");
            record.reason =
              "Native session harness/epoch changed; inspect before retry";
            await save(ctx);
            continue;
          }
          record.harness = laneHarness;
          if (sessionEpoch) record.sessionEpoch = sessionEpoch;
          else delete record.sessionEpoch;
          const adapter = adapters[laneHarness];
          const runId = `${Date.now()}-${randomUUID()}`;
          const logs = join(directory, "runs", work.lane);
          const output = join(logs, `${runId}.result.json`);
          const allNotes = state.notices[work.lane] ?? [];
          const applicable = allNotes.filter((note) =>
            noteAppliesTo(note, work, coordinatorOf(ctx.config)),
          );
          const bounded = boundedNotes(applicable);
          const notes = applicable.slice(0, bounded.count);
          let invocation: ReturnType<typeof command>;
          let promptText: string;
          try {
            invocation = command(
              ctx.config,
              record,
              schema,
              output,
              join(directory, "pi-sessions"),
            );
            promptText = await prompt(
              work,
              ctx.config,
              bounded.encoded,
              adapter,
              board,
            );
          } catch (error) {
            transition(state, record, "paused", "failure");
            record.reason =
              `Native prompt preparation failed: ${error instanceof Error ? error.message : "inspect configuration"}`.slice(
                0,
                500,
              );
            record.finishedAt = new Date().toISOString();
            delete record.finalState;
            state.records[work.key] = record;
            await save(ctx);
            continue;
          }
          const location = gitLocation(cwd);
          const before = await progress(
            board,
            cwd,
            work,
            coordinatorOf(ctx.config),
            location,
          );
          // Git above runs synchronously: let a pending stop signal in, then
          // honour it while nothing is recorded or started for this work.
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (signal.aborted) break;
          record.cwd = cwd;
          delete record.permissionDenials;
          delete record.permissionDenialsKnown;
          delete record.reportedCostUsd;
          delete record.costKnown;
          transition(state, record, "running");
          delete record.cancelRequested;
          delete record.pauseId;
          record.reason = work.reason;
          record.startedAt = new Date().toISOString();
          record.runs = record.runs.filter((t) => Date.now() - t < 3600000);
          record.runs.push(Date.now());
          delete record.finalState;
          delete record.finishedAt;
          delete record.exitCode;
          delete record.exitSignal;
          delete record.failureLog;
          state.records[work.key] = record;
          await durableMkdir(logs, { root: directory });
          await writeFile(output, "", { flag: "wx", mode: 0o600 });
          record.runId = runId;
          let trace: Awaited<ReturnType<typeof traces.begin>>;
          try {
            trace = await traces.begin({
              runId,
              lane: work.lane,
              task: work.task,
              harness: record.harness ?? "codex",
            });
          } catch {
            transition(state, record, "paused", "failure");
            delete record.runId;
            record.reason =
              "Operational trace storage unavailable; inspect private disk";
            record.finishedAt = new Date().toISOString();
            await save(ctx);
            continue;
          }
          if (record.sessionId) trace.session(record.sessionId);
          let traceIOFailed = false;
          const emitTrace = (input: TraceInput) => {
            void trace.emit(input).catch(() => {
              traceIOFailed = true;
              record.traceLimited = true;
            });
          };
          let child: ChildProcess;
          const childEnvironment = harnessEnvironment(laneHarness, {
            passEnv: ctx.config.lanes[work.lane]?.passEnv,
            provider:
              laneHarness === "pi"
                ? ctx.config.lanes[work.lane]?.piModel?.provider
                : ctx.config.lanes[work.lane]?.model?.split("/")[0],
          });
          const errorOutput = new ErrorOutput(
            credentialValues(childEnvironment),
          );
          const owned: OwnedRun = {
            version: 1,
            runId,
            lane: work.lane,
            task: work.task,
            pid: null,
            identity: null,
            launchedAt: record.startedAt,
          };
          try {
            await trace.emit({ kind: "started" });
            if (adapter.sessionDirectory)
              await durableMkdir(join(directory, "pi-sessions"), {
                root: directory,
              });
            await save(ctx); // Write-ahead ownership before a detached process exists.
            recordOwnedRun(directory, owned);
            // Native session files inherit a private mask; restore before yielding.
            const previousMask = process.umask(0o077);
            try {
              child = spawn(invocation.binary, invocation.args, {
                cwd,
                env: {
                  ...childEnvironment,
                  // Board only: the control directory is never given to a child.
                  CREWPLANE_COORD_DIR: store,
                  CREWPLANE_HEADLESS_LANE: work.lane,
                  CREWPLANE_RUN_ID: runId,
                },
                stdio: ["pipe", "pipe", "pipe"],
                detached: process.platform !== "win32",
              });
            } finally {
              process.umask(previousMask);
            }
          } catch (error) {
            transition(state, record, "paused", "failure");
            record.reason =
              "Native launch preparation failed; inspect storage and retry";
            record.finishedAt = new Date().toISOString();
            await trace.finish("paused", null, { failure: true });
            throw error;
          }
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
          children.set(work.key, child);
          // A child that never started (no pid) has not received anything.
          if (child.pid !== undefined && notes.length) {
            record.deliveredNotes = notes;
            keepNotes(
              state,
              work.lane,
              allNotes.filter((note) => !notes.includes(note)),
            );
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
          let buffer = "";
          let droppingLine = false;
          let timedOut = false;
          let stderrOmitted = false,
            stdoutOmitted = false;
          const consumeLine = (line: string) => {
            if (!line.trim()) return;
            try {
              if (line.length > 4 * 1024 * 1024)
                throw new Error("Oversized native metadata");
              const event = JSON.parse(line);
              const previousInput = stream.inputTokens,
                previousOutput = stream.outputTokens;
              adapter.consume(stream, event);
              if (stream.sessionId) {
                const changed = record.sessionId !== stream.sessionId;
                record.sessionId = stream.sessionId;
                if (changed)
                  void save(ctx).catch(() => {
                    traceIOFailed = true;
                  });
                trace.session(stream.sessionId);
              }
              // Rejected events must not add usage/assistant evidence the record lacks.
              if (!stream.invalid)
                for (const metadata of nativeTrace(invocation.harness, event))
                  emitTrace(metadata);
              if (stream.observedModel)
                record.observedModel = stream.observedModel;
              record.inputTokensKnown ||= stream.inputTokensKnown === true;
              record.outputTokensKnown ||= stream.outputTokensKnown === true;
              record.inputTokens = addTokens(
                record.inputTokens,
                stream.inputTokens - previousInput,
              );
              record.outputTokens = addTokens(
                record.outputTokens,
                stream.outputTokens - previousOutput,
              );
            } catch {
              if (adapter.strictStream) stream.invalid = true;
              if (!stdoutOmitted) {
                stdoutOmitted = true;
                emitTrace({ kind: "omitted", channel: "stdout" });
              }
            }
          };
          child.stdout?.setEncoding("utf8");
          child.stderr?.setEncoding("utf8");
          child.stdout?.on("data", (chunk: string) => {
            let text = chunk;
            if (droppingLine) {
              const newline = text.indexOf("\n");
              if (newline < 0) return;
              text = text.slice(newline + 1);
              droppingLine = false;
            }
            buffer += text;
            let end = buffer.indexOf("\n");
            while (end >= 0) {
              const line = buffer.slice(0, end);
              buffer = buffer.slice(end + 1);
              consumeLine(line);
              end = buffer.indexOf("\n");
            }
            if (buffer.length > 4 * 1024 * 1024) {
              buffer = "";
              droppingLine = true;
              if (adapter.strictStream) stream.invalid = true;
              emitTrace({ kind: "omitted", channel: "stdout" });
            }
          });
          child.stderr?.on("data", (chunk: string) => {
            errorOutput.add(chunk);
            if (!stderrOmitted) {
              stderrOmitted = true;
              emitTrace({ kind: "omitted", channel: "stderr" });
            }
          });
          const groupAlive = () => {
            const target = groupTarget(record);
            return target !== undefined && probe(target) !== "dead";
          };
          const killGroup = (name: NodeJS.Signals) => signalGroup(record, name);
          let forcedDrain = false;
          let closed = false;
          let deadlineDrainTimer: ReturnType<typeof setTimeout> | undefined;
          let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
          const timer = setTimeout(
            () => {
              timedOut = true;
              killGroup("SIGTERM");
              deadlineDrainTimer = setTimeout(
                () => done(1),
                options.cleanupGraceMs ?? 1000,
              );
            },
            options.runTimeoutMs ??
              (ctx.config.lanes[work.lane]?.maxRunMinutes ??
                ctx.config.maxRunMinutes) * 60000,
          );
          let launchError: string | null = null;
          /** Best-effort: a log that cannot be written must not cost the outcome. */
          const keepErrorOutput = async (exit: string) => {
            const kept = errorOutput.read();
            if (!kept.text) return "none" as const;
            try {
              record.failureLog = await writeFailureLog(
                directory,
                {
                  runId,
                  lane: work.lane,
                  task: work.task,
                  harness: laneHarness,
                  exit,
                  at: new Date().toISOString(),
                },
                kept,
              );
            } catch (error) {
              console.error(
                `crewplane: the error output of ${work.lane} could not be kept (${(error as NodeJS.ErrnoException).code ?? "unknown"})`,
              );
              return "lost" as const;
            }
            console.error(
              `crewplane: ${work.lane} failed (${exit}); error output: ${join(directory, record.failureLog)}`,
            );
            await pruneFailureLogs(directory);
            return "kept" as const;
          };
          const groupStuck = new Error("Process group cleanup unverified");
          const finish = async (
            code: number | null,
            exitSignal: NodeJS.Signals | null,
          ) => {
            clearTimeout(timer);
            clearTimeout(deadlineDrainTimer);
            clearTimeout(exitDrainTimer);
            // A final event without a trailing newline is still complete.
            if (buffer && !droppingLine) {
              consumeLine(buffer);
              buffer = "";
            }
            // The first proof that the group is gone is final: probing again can
            // only turn it back into doubt (a busy host defeats the zombie scan).
            const groupGone = async () => {
              const until = Date.now() + (options.cleanupGraceMs ?? 1000);
              while (groupAlive()) {
                if (Date.now() >= until) return false;
                await new Promise((r) => setTimeout(r, 20));
              }
              return true;
            };
            if (groupAlive()) {
              killGroup("SIGTERM");
              if (!(await groupGone())) {
                killGroup("SIGKILL");
                if (!(await groupGone())) throw groupStuck;
              }
            }
            const stdioDeadline = Date.now() + (options.stdioGraceMs ?? 1000);
            while (!closed && Date.now() < stdioDeadline)
              await new Promise((resolve) => setTimeout(resolve, 20));
            forcedDrain = !closed;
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
            const final: unknown = outcome.final;
            const valid =
              validFinal(final) && !stream.invalid && !!stream.sessionId;
            const denialsKnown = stream.permissionDenialsKnown === true;
            const denials = denialsKnown ? (stream.permissionDenials ?? 0) : 0;
            if (denialsKnown) {
              record.permissionDenials = denials;
              record.permissionDenialsKnown = true;
            } else {
              delete record.permissionDenials;
              delete record.permissionDenialsKnown;
            }
            if (stream.costKnown && stream.reportedCostUsd !== undefined) {
              record.reportedCostUsd = stream.reportedCostUsd;
              record.costKnown = true;
            } else {
              delete record.reportedCostUsd;
              delete record.costKnown;
            }
            // However the harness reacted to SIGTERM, a cancelled run is not a
            // completed turn and must wait for the operator.
            const cancelled = record.cancelRequested === true;
            delete record.cancelRequested;
            const deniedReady =
              valid &&
              final.state === "ready" &&
              denials > 0 &&
              work.task !== null;
            const budgetPause = stream.budgetExceeded === true;
            if (valid && outcome.persist) await atomic(output, final);
            // A momentarily unreadable board must not cost a finished run its
            // result; without one, progress is unknown, not absent.
            let current: Board | undefined;
            for (let attempt = 0; !current && attempt < 5; attempt++) {
              if (attempt) await new Promise((r) => setTimeout(r, 500));
              current = await readBoard(ctx.config.root).catch(() => undefined);
            }
            const completedBoard = current ?? board;
            const after = await progress(
              completedBoard,
              cwd,
              work,
              coordinatorOf(ctx.config),
              location,
            );
            const explicitWait =
              awaitsReply(completedBoard, work, takenOverRequests(state)) ||
              completedBoard.tasks.some(
                (t) =>
                  t.id === work.task && t.live?.status?.state === "blocked",
              );
            const wait = evaluateTurnWait({
              previousNoProgress:
                work.lane === coordinatorOf(ctx.config) &&
                (notes.some(fromOperator) ||
                  work.events.some((e) => !record.seen.includes(e)))
                  ? 0
                  : record.noProgress,
              progressChanged: !current || after !== before,
              finalState: valid ? final.state : "working",
              failure:
                forcedDrain || cancelled
                  ? "cli"
                  : traceIOFailed
                    ? "trace"
                    : timedOut
                      ? "timeout"
                      : code !== 0
                        ? "cli"
                        : !valid
                          ? "invalid"
                          : null,
              operatorHeld:
                state.instanceHeld === true || state.held.includes(work.lane),
              pendingEventIds: [],
              seenEventIds: [],
              explicitWait,
            });
            const advisory =
              adapter.capabilities.nativeTools === "disabled" &&
              valid &&
              code === 0 &&
              !cancelled &&
              !timedOut &&
              !traceIOFailed &&
              !forcedDrain &&
              !deniedReady &&
              !budgetPause;
            if (advisory) {
              record.finalState = final.state;
              record.summary = final.summary;
              markSeen(record, work, board);
              record.noProgress = 0;
              record.waitingForEvent = false;
              record.progress = after;
              record.pauseId ??= randomUUID();
              transition(state, record, "paused", "decision");
              record.reason = `Advisory output recorded; operator review required. Approve: you take the findings over and this review is not run again. Deny: it runs once more with your note. Findings: ${final.summary.slice(0, 500)}`;
              await trace.finish("finished", final.state);
              console.log(
                JSON.stringify({
                  lane: work.lane,
                  event: "finished",
                  code: record.exitCode,
                  status: record.status,
                }),
              );
              await save(ctx);
              await rotateLogs(logs);
              return;
            }
            record.noProgress = wait.noProgress;
            record.waitingForEvent = wait.disposition === "waiting";
            record.progress = after;
            // An operator's cancel and a reached budget are not failures.
            const failed =
              forcedDrain ||
              (!cancelled &&
                !budgetPause &&
                (timedOut ||
                  traceIOFailed ||
                  deniedReady ||
                  code !== 0 ||
                  !valid));
            const exit = describeExit({
              code,
              signal: exitSignal,
              launchError,
            });
            const kept = failed ? await keepErrorOutput(exit) : "none";
            const pause =
              cancelled && !forcedDrain
                ? "Cancelled by operator; retry when ready"
                : timedOut
                  ? "Time budget reached"
                  : budgetPause
                    ? "Native budget cap reached; inspect before retry"
                    : forcedDrain
                      ? `The agent exited, but something it started still holds its output open${group ? ` (it began in process group ${group})` : ""}. Find and end it, then retry and confirm the cleanup`
                      : traceIOFailed
                        ? "Operational trace persistence unavailable"
                        : deniedReady
                          ? "Native permission denials recorded; inspect lane policy before accepting ready"
                          : code !== 0
                            ? `CLI run failed (${exit})${kept === "none" && !launchError ? "; it wrote no error output" : ""}`
                            : !valid
                              ? "No valid final result; inspect before retry"
                              : final.state === "needs_operator"
                                ? "Operator input needed"
                                : wait.reason === "operator"
                                  ? "Operator hold"
                                  : wait.reason === "no-progress"
                                    ? "Two runs without recorded progress; inspect before retry"
                                    : null;
            if (
              valid &&
              code === 0 &&
              !cancelled &&
              !timedOut &&
              !traceIOFailed &&
              !forcedDrain &&
              !deniedReady &&
              !budgetPause
            ) {
              record.finalState = final.state;
              markSeen(record, work, board);
            }
            const kind: RecordState["pauseKind"] | null =
              deniedReady || budgetPause
                ? "failure"
                : pause
                  ? wait.reason === "operator"
                    ? final && valid && final.state === "needs_operator"
                      ? "decision"
                      : "operator"
                    : wait.reason === "no-progress"
                      ? "no-progress"
                      : "failure"
                  : null;
            if (kind === "decision" && !record.pauseId)
              record.pauseId = randomUUID();
            returnNotes(state, record);
            record.summary = valid ? final.summary : "";
            transition(state, record, pause ? "paused" : "idle", kind);
            record.reason = pause
              ? `${pause}${kept === "kept" ? `; see ${record.failureLog} in the control directory` : kept === "lost" ? "; its error output could not be kept" : ""}`
              : valid
                ? final.summary.slice(0, 500)
                : "Turn complete";
            await trace.finish(
              pause ? "paused" : "finished",
              valid ? final.state : null,
              {
                // Run failures trace as errors; decision/operator/budget pauses are not failures.
                failure:
                  !!pause &&
                  !budgetPause &&
                  (record.pauseKind === "failure" ||
                    record.pauseKind === "no-progress"),
              },
            );
            console.log(
              JSON.stringify({
                lane: work.lane,
                event: "finished",
                code: record.exitCode,
                status: record.status,
              }),
            );
            await save(ctx);
            await rotateLogs(logs);
          };
          let finished = false;
          const done = (
            code: number | null,
            exitSignal: NodeJS.Signals | null = null,
          ) => {
            if (finished) return;
            finished = true;
            const completion = finish(code, exitSignal)
              .catch(async (error) => {
                // The operator needs the cause; it is not kept in the state.
                console.error(
                  `crewplane: result handling failed for ${work.lane}: ${String(error instanceof Error ? error.message : error).slice(0, 500)}`,
                );
                transition(state, record, "paused", "failure");
                returnNotes(state, record);
                delete record.cancelRequested;
                record.reason =
                  error === groupStuck
                    ? `The agent's processes did not end${record.processGroupId ? ` (process group ${record.processGroupId})` : ""}. End them, then retry and confirm the cleanup`
                    : "Result handling failed; inspect controlled result and storage before retry";
                record.finishedAt = new Date().toISOString();
                if (!record.failureLog)
                  await keepErrorOutput("result handling failed");
                // Retain unverified group identity; retry must not overlap it.
                await trace
                  .finish("paused", null, { failure: true })
                  .catch(() => {});
                await save(ctx);
              })
              .then(async () => {
                // The outcome is persisted; a retained group keeps its record.
                if (!record.pid && !record.processGroupId)
                  await forgetOwnedRun(directory, runId).catch(() => {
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
          child.on("error", (error: NodeJS.ErrnoException) => {
            // Also emitted when a signal could not be sent; that is no launch.
            if (child.pid === undefined) launchError = error.code ?? "unknown";
            done(1);
          });
          child.on("close", (code, exitSignal) => {
            closed = true;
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
          try {
            await save(ctx);
          } catch (error) {
            killGroup("SIGKILL");
            throw error;
          }
          child.stdin?.end(promptText);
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

/** A completed turn has read what it was given: messages, events and notes. */
function markSeen(record: RecordState, work: Work, board: Board) {
  const delivered = board.messages.filter((m) =>
    work.events.includes(`message:${m.id}`),
  );
  const cursor = messageCursor(delivered);
  if (
    cursor.seenMessagesThrough &&
    (!record.seenMessagesThrough ||
      cursor.seenMessagesThrough >= record.seenMessagesThrough)
  ) {
    record.seenMessagesAtBoundary =
      cursor.seenMessagesThrough === record.seenMessagesThrough
        ? [
            ...new Set([
              ...(record.seenMessagesAtBoundary ?? []),
              ...cursor.seenMessagesAtBoundary,
            ]),
          ]
        : cursor.seenMessagesAtBoundary;
    record.seenMessagesThrough = cursor.seenMessagesThrough;
  }
  record.seen = [...new Set([...record.seen, ...work.events])].filter(
    (event) => !event.startsWith("message:") && work.events.includes(event),
  );
  delete record.deliveredNotes;
}
function messageCursor(messages: Array<{ id: string; at: string }>) {
  const through =
    messages
      .map((m) => m.at)
      .sort()
      .at(-1) ?? "";
  return {
    ...(through ? { seenMessagesThrough: through } : {}),
    seenMessagesAtBoundary: messages
      .filter((m) => m.at === through)
      .map((m) => m.id),
  };
}

function occupiedTaskScope(
  board: Board,
  occupiedTask: string | null,
  candidateTask: string,
) {
  if (occupiedTask === candidateTask) return true;
  const left = board.tasks.find((task) => task.id === occupiedTask)?.live?.scope
    ?.paths;
  const right = board.tasks.find((task) => task.id === candidateTask)?.live
    ?.scope?.paths;
  // Unknown retained ownership cannot establish disjoint writable scopes.
  if (!left || !right) return true;
  return left.some((path) =>
    right.some(
      (other) =>
        path === other ||
        path.startsWith(`${other}/`) ||
        other.startsWith(`${path}/`),
    ),
  );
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
