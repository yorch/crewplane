import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { bindControl, ensureControlDirectory } from "../control.ts";
import {
  type Control,
  closedDecision,
  control,
  isNarrowingAction,
} from "../engine/control-policy.ts";
import { queueControl } from "../engine/control-queue.ts";
import { endedOutcome, endUnsupervisedRuns } from "../engine/end-runs.ts";
import { commandHelp } from "../help.ts";
import { storageFault } from "../io.ts";
import { isProcessAlive } from "../liveness.ts";
import { readBoundedJson } from "../migrate.ts";
import { printablePath } from "../project.ts";
import {
  cleanupNotice,
  cleanupsStillAlive,
  describeRuns,
  leaseHolder,
  liveAgents,
  type RunRecord,
  unconfirmedCleanups,
  unsupervisedNotice,
  unsupervisedRunsIn,
  usableState,
} from "../run-ownership.ts";
import {
  type Invocation,
  optional,
  options,
  output,
  readConfig,
  unknownAgent,
} from "./shared.ts";

/** Options each control verb accepts besides `controlOptions`. */
const verbOptions: Record<string, string[]> = {
  pause: ["--lane", "--all"],
  resume: ["--lane", "--all"],
  stop: ["--cancel-active"],
  rollout: [],
  cancel: ["--lane", "--run", "--all"],
  retry: ["--lane", "--task", "--confirm-cleanup", "--new-session", "--text"],
  resolve: ["--lane", "--task", "--pause", "--approve", "--deny", "--text"],
  nudge: ["--lane", "--task", "--text"],
};
const controlOptions = [
  "--wait",
  "--expect-rev",
  "--expect-run",
  "--expect-session",
];
const booleanOptions = [
  "--all",
  "--cancel-active",
  "--confirm-cleanup",
  "--new-session",
  "--approve",
  "--deny",
];
function requireTrue(opts: Record<string, string>, names: string[]) {
  for (const name of names)
    if (opts[name] !== undefined && opts[name] !== "true")
      throw new Error(
        `${name} takes an explicit true (got ${printablePath(opts[name])})`,
      );
}
function controlOptionsFor(verb: string, args: string[]) {
  const all = [...Object.values(verbOptions).flat(), ...controlOptions];
  const opts = options(args, all);
  for (const key of Object.keys(opts))
    if (!controlOptions.includes(key) && !verbOptions[verb]?.includes(key))
      throw new Error(`${key} does not apply to ${verb}`);
  requireTrue(opts, booleanOptions);
  return opts;
}
/** What a control the policy refused is missing, in the operator's terms. */
function controlProblem(verb: string, opts: Record<string, string>): string {
  const lane = opts["--lane"] !== undefined;
  const need = (names: string[]) => {
    const missing = names.filter((name) => opts[name] === undefined);
    return missing.length ? `${verb} needs ${missing.join(" and ")}` : null;
  };
  let problem: string | null = null;
  if (verb === "pause" || verb === "resume") {
    if (lane === (opts["--all"] !== undefined))
      problem = `${verb} needs exactly one of --lane ID or --all true`;
  } else if (verb === "cancel") {
    if (opts["--all"] === undefined) problem = need(["--lane", "--run"]);
    else if (lane || opts["--run"] !== undefined)
      problem = "cancel --all true cannot be combined with --lane or --run";
  } else if (verb === "retry") {
    const fresh = opts["--new-session"] !== undefined;
    const cleanup = opts["--confirm-cleanup"] !== undefined;
    problem = need(
      fresh
        ? ["--lane", "--task", "--text"]
        : cleanup
          ? ["--lane", "--text"]
          : ["--lane"],
    );
    if (!problem && fresh && cleanup)
      problem = "--new-session cannot be combined with --confirm-cleanup";
    if (!problem && !fresh && !cleanup && opts["--task"] !== undefined)
      problem =
        "--task applies to retry only with --new-session true or --confirm-cleanup true";
  } else if (verb === "resolve") {
    const decisions = ["--approve", "--deny"].filter(
      (name) => opts[name] !== undefined,
    ).length;
    const missing = ["--lane", "--pause", "--text"].filter(
      (name) => opts[name] === undefined,
    );
    if (decisions === 0) missing.push("--approve true or --deny true");
    if (decisions === 2)
      problem = "resolve takes only one of --approve true or --deny true";
    else if (missing.length) problem = `resolve needs ${missing.join(" and ")}`;
  } else if (verb === "nudge") problem = need(["--lane", "--text"]);
  return `${problem ?? `${verb} was given a value it cannot accept (check the agent ID, task ID, run, pause ID and text)`}\n${commandHelp(verb)}`;
}
/** What the verbs read of `state.json`. */
interface SupervisorState {
  generation?: string;
  laneRev?: Record<string, number>;
  held?: string[];
  records?: Record<
    string,
    RunRecord & {
      sessionId?: string;
      cleanupUnverified?: boolean;
      pauseKind?: string;
    }
  >;
  controlLog?: Array<{ id: string; outcome: string; code: string }>;
  running?: boolean;
  pid?: number;
  supervisorVersion?: string;
}
/** The control the options ask for, pinned to the state it was decided on. */
function decodeControl(
  command: string,
  opts: Record<string, string>,
  state: SupervisorState | null,
): Control {
  const lane = opts["--lane"];
  const task = opts["--task"];
  const widening = ["retry", "resolve", "resume"].includes(command);
  if (
    opts["--expect-rev"] !== undefined &&
    !(
      /^\d+$/.test(opts["--expect-rev"]) &&
      Number.isSafeInteger(Number(opts["--expect-rev"]))
    )
  )
    throw new Error("--expect-rev must be a non-negative integer");
  const expectedRev =
    opts["--expect-rev"] !== undefined
      ? Number(opts["--expect-rev"])
      : widening && lane && state
        ? (state.laneRev?.[lane] ?? 0)
        : undefined;
  const targetRecords =
    state && lane && task
      ? Object.values(state.records ?? {}).filter(
          (record) => record.lane === lane && record.task === task,
        )
      : [];
  const targetRecord =
    targetRecords.length === 1 ? targetRecords[0] : undefined;
  const value = control({
    action: command,
    ...(opts["--confirm-cleanup"] === "true" ? { confirmCleanup: true } : {}),
    generation: state?.generation,
    ...(lane ? { lane } : {}),
    ...(task ? { task } : {}),
    ...(opts["--new-session"] === "true" ? { newSession: true } : {}),
    ...(opts["--text"] ? { text: opts["--text"] } : {}),
    ...(opts["--approve"] === "true" ? { resolution: "approve" as const } : {}),
    ...(opts["--deny"] === "true" ? { resolution: "deny" as const } : {}),
    ...(opts["--pause"] ? { pauseId: opts["--pause"] } : {}),
    ...(opts["--all"] === "true" ? { all: true } : {}),
    ...(opts["--run"] ? { run: opts["--run"] } : {}),
    ...(opts["--cancel-active"] === "true" ? { cancelActive: true } : {}),
    ...(expectedRev !== undefined ? { expectRev: expectedRev } : {}),
    ...(opts["--expect-run"]
      ? { expectRun: opts["--expect-run"] }
      : command === "retry" &&
          opts["--confirm-cleanup"] === "true" &&
          targetRecord?.runId
        ? { expectRun: targetRecord.runId }
        : {}),
    ...(opts["--expect-session"]
      ? { expectSession: opts["--expect-session"] }
      : command === "retry" &&
          opts["--new-session"] === "true" &&
          targetRecord?.sessionId
        ? { expectSession: targetRecord.sessionId }
        : {}),
    issuer: "cli",
    at: new Date().toISOString(),
  });
  const undecided =
    command === "resolve" &&
    (opts["--approve"] === undefined) === (opts["--deny"] === undefined);
  if (value.action === "invalid" || undecided)
    throw new Error(controlProblem(command, opts));
  if (opts["--wait"] !== undefined) {
    const seconds = Number(opts["--wait"]);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60)
      throw new Error("Wait must be an integer from 1 to 60 seconds");
  }
  return value;
}
/** Refuse an agent that is not configured; a halting verb needs proof of it. */
async function checkAgent(
  lane: string,
  { command, controlDir, directory }: Invocation,
  readIn: (path: string) => Promise<unknown>,
) {
  if (isNarrowingAction(command)) {
    // Narrowing must never be blocked by a missing or foreign config: the
    // check applies only to the private config, and only when it exists.
    const known = (
      (await readIn(join(directory, "config.json")).catch(() => null)) as {
        lanes?: Record<string, unknown>;
      } | null
    )?.lanes;
    if (known && !(lane in known)) {
      if (directory === controlDir)
        throw unknownAgent(lane, Object.keys(known));
      console.error(
        "crewplane: that agent is not in the (unverified) legacy configuration; queueing anyway",
      );
    }
  } else {
    const { lanes } = await readConfig(directory);
    if (!(lane in lanes)) throw unknownAgent(lane, Object.keys(lanes));
  }
}
/**
 * End runs whose supervisor is gone. Returns what happened, or null when a
 * live supervisor has to do it, or there is nothing to end.
 */
async function endLeftRuns(id: string, value: Control, controlDir: string) {
  const result = await endUnsupervisedRuns({
    control: controlDir,
    matches: (run) =>
      value.action === "stop" ||
      value.all === true ||
      (run.lane === value.lane && run.runId === value.run),
    id,
    value,
    onBlocked: (error) =>
      console.error(
        `crewplane: the agents of an ended supervisor could not be ended: ${storageFault(error) ?? (error instanceof Error ? error.message : "the supervisor lease is not free")}`,
      ),
  });
  if (!result) return null;
  if (result.unrecorded)
    console.error(
      `crewplane: this could not be recorded in ${printablePath(controlDir)}: ${result.unrecorded}. Once it can be written again, crewplane start pauses the ended runs as interrupted`,
    );
  const left = unsupervisedNotice([...result.remaining, ...result.unproven]);
  if (left) {
    console.error(`crewplane: ${left}`);
    process.exitCode = 2;
  }
  return {
    id,
    ...endedOutcome(result),
    ...result,
    activation: false,
  };
}
/** `--wait`: what the supervisor recorded for a control, or null if nothing. */
async function awaitOutcome(
  id: string,
  seconds: number,
  readState: () => Promise<unknown>,
) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    // A damaged state is written anew by the supervisor's next save.
    const current = (await readState().catch(
      () => null,
    )) as SupervisorState | null;
    const entry = current?.controlLog?.find((item) => item.id === id);
    if (entry) return { entry, held: current?.held };
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}
const outcomeExit = (outcome: string) =>
  outcome === "applied" || outcome === "noop"
    ? 0
    : outcome === "refused" || outcome === "invalid"
      ? 2
      : 3;

/** A command that storage refused: nothing is queued, so say what still runs. */
function notQueued(
  command: string,
  controlDir: string,
  fault: string,
  /** The command file exists; only its directory could not be flushed. */
  published: boolean,
): Error {
  const { runs, doubts } = liveAgents(controlDir);
  const verified = runs.filter((run) => run.verified);
  const supervisor = leaseHolder(controlDir);
  const text = [
    published
      ? `${command} was queued, but may be lost if this computer stops now: ${printablePath(controlDir)} could not be flushed: ${fault}.`
      : `${command} was NOT queued and has no effect: ${printablePath(controlDir)} cannot be written: ${fault}.`,
    runs.length
      ? `Alive now: ${describeRuns(runs)}.`
      : "No live agent is on record.",
    ...doubts.map((doubt) => `But ${printablePath(doubt)}.`),
    ...cleanupNotices(controlDir).map((notice) => `${notice}.`),
    `Free space there or make it writable again, then repeat the command.`,
  ];
  if (isNarrowingAction(command)) {
    if (verified.length)
      text.push(
        `If you cannot, end ${verified.length === 1 ? "the agent" : "the agents"} yourself: \`kill -TERM -- ${verified.map((run) => `-${run.pid}`).join(" ")}\`.`,
      );
    if (supervisor !== null)
      text.push(
        `The supervisor is PID ${supervisor}: \`kill -TERM ${supervisor}\` makes it start nothing more and end after its live runs.`,
      );
  }
  return new Error(text.join(" "));
}
/** Refuse to confirm a cleanup while a process of that run is found alive. */
function checkCleanup(value: Control, state: SupervisorState | null) {
  const records = Object.values(state?.records ?? {}).filter(
    (r) =>
      r.lane === value.lane &&
      (value.task === undefined || r.task === value.task) &&
      (value.expectRun === undefined || r.runId === value.expectRun),
  );
  const alive = cleanupsStillAlive(records);
  if (alive.length)
    throw new Error(
      `Cleanup not confirmed; nothing was queued. ${alive.map(cleanupNotice).join(". ")}`,
    );
  for (const run of unconfirmedCleanups(records))
    if (!run.searched) console.error(`crewplane: ${cleanupNotice(run)}`);
}
/** Runs that ended, but may have left processes behind. */
const cleanupNotices = (controlDir: string) =>
  unconfirmedCleanups(
    Object.values(usableState(controlDir)?.records ?? {}),
  ).map(cleanupNotice);
/** Why a command has no supervisor to carry it out, with no false all-clear. */
function unsupervisedText(command: string, controlDir: string): string {
  if (command === "pause")
    return "no supervisor is running; the pause applies when a supervisor starts";
  if (!isNarrowingAction(command))
    return `no supervisor is running; this ${command} is bound to the current generation and will be refused as stale by the next start. Run crewplane start, then run ${command} again`;
  const { runs, doubts } = liveAgents(controlDir);
  const cleanups = cleanupNotices(controlDir);
  if (!runs.length && !doubts.length && !cleanups.length)
    return `no supervisor and no agent is running; nothing to ${command}`;
  return [
    `no supervisor is running to carry out this ${command}, so it has no effect`,
    ...(runs.length ? [] : ["No live agent was found"]),
    ...doubts.map((doubt) => `But ${printablePath(doubt)}`),
    ...(doubts.length
      ? ["Look for agents with `ps -axo pid,pgid,lstart,command`"]
      : []),
    ...cleanups,
  ].join(". ");
}

/** Every control verb: decode it, check its target, queue it, report. */
export async function controlCommand(invocation: Invocation) {
  const id = randomUUID();
  try {
    await queueCommand(invocation, id);
  } catch (error) {
    const fault = storageFault(error);
    if (fault === null || invocation.directory !== invocation.controlDir)
      throw error;
    throw notQueued(
      invocation.command,
      invocation.controlDir,
      fault,
      existsSync(join(invocation.controlDir, "commands", `${id}.json`)),
    );
  }
}
async function queueCommand(invocation: Invocation, id: string) {
  const {
    also,
    bypassedPin,
    command,
    controlDir,
    directory,
    identity,
    rest,
    store,
  } = invocation;
  const opts = controlOptionsFor(command, rest);
  // Files of an agent-writable legacy directory are only read bounded and
  // non-blocking; failure is "absent".
  const readIn = async (path: string): Promise<unknown> =>
    directory === controlDir && path.startsWith(`${controlDir}/`)
      ? await optional(path)
      : readBoundedJson(path);
  // Halting never depends on a readable state; widening does.
  const state = (await readIn(join(directory, "state.json")).catch((error) => {
    if (!isNarrowingAction(command)) throw error;
    console.error(`crewplane: ${(error as Error).message}`);
    return null;
  })) as SupervisorState | null;
  // A queued verb is interpreted by the release that owns the live supervisor,
  // so a mismatched binary has to say when its own vocabulary may not apply.
  if (bypassedPin && state?.running && state.supervisorVersion !== pkg.version)
    console.error(
      state.supervisorVersion
        ? `crewplane: supervisor ${state.supervisorVersion} interprets queued commands; it may ignore ${command}. Queue it with that release's binary instead`
        : `crewplane: the running supervisor's release is unknown; it may ignore ${command}. Queue it with the pinned release's binary instead`,
    );
  const value = decodeControl(command, opts, state);
  if (value.lane) await checkAgent(value.lane, invocation, readIn);
  if (value.action === "retry" && value.confirmCleanup)
    checkCleanup(value, state);
  if (directory === controlDir) {
    await ensureControlDirectory(directory);
    await bindControl(store, directory, identity, {
      narrowing: isNarrowingAction(command),
    });
  }
  const endsRuns =
    command === "cancel" || (command === "stop" && value.cancelActive);
  if (endsRuns && directory === controlDir) {
    const ended = await endLeftRuns(id, value, controlDir);
    if (ended) return output(ended);
  }
  // Narrowing verbs are safe to apply late, so ambiguous legacy liveness
  // queues them in every candidate directory (shared with the dashboard).
  const { running: anyRunning } = await queueControl({
    id,
    value,
    controlDir,
    target: { directory, also },
    knownRunning: state?.running === true && isProcessAlive(state.pid),
    warn: (message) => console.error(message),
  });
  // A fresh heartbeat left by a killed supervisor is not a running one.
  const killed =
    state?.running === true && !isProcessAlive(state.pid) && !also.length;
  // The lease outweighs a state that is damaged or names another process.
  const holder = leaseHolder(controlDir);
  const unsupervised = (!anyRunning || killed) && holder === null;
  if ((!anyRunning || killed) && holder !== null)
    console.error(
      `crewplane: the supervisor state does not name a live supervisor, but PID ${holder} holds its lease; queued for it. Check with crewplane status that it is carried out`,
    );
  // A pause still applies at the next start; every other verb goes stale.
  const willBeStale = unsupervised && command !== "pause";
  if (unsupervised)
    console.error(`crewplane: ${unsupervisedText(command, controlDir)}`);
  const leftRunning = unsupervisedNotice(unsupervisedRunsIn(controlDir));
  if (leftRunning) console.error(`crewplane: ${leftRunning}`);
  // `resume --all` lifts the instance hold only; say which agents stay held.
  const releasing = command === "resume" && value.all === true;
  const noteHeld = (held: string[] | undefined) => {
    if (!releasing || !held?.length) return;
    console.error(
      `crewplane: still held individually: ${held.map(printablePath).join(", ")}. Release each with crewplane resume --lane ID`,
    );
  };
  if (opts["--wait"] !== undefined && willBeStale) {
    noteHeld(state?.held);
    process.exitCode = 3;
    return output({ id, outcome: "queued", activation: false });
  }
  if (opts["--wait"] !== undefined) {
    const settled = await awaitOutcome(id, Number(opts["--wait"]), () =>
      readIn(join(directory, "state.json")),
    );
    noteHeld((settled ?? state)?.held);
    if (settled?.entry.code === "DECISION_CLOSED")
      console.error(`crewplane: ${closedDecision}`);
    process.exitCode = settled ? outcomeExit(settled.entry.outcome) : 124;
    return output(
      settled
        ? {
            id,
            outcome: settled.entry.outcome,
            code: settled.entry.code,
            activation: false,
          }
        : { id, outcome: "queued", activation: false },
    );
  }
  noteHeld(state?.held);
  return output({ queued: command, id, activation: false });
}
