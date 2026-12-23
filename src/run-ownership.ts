import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import type { State } from "./contracts.ts";
import { validState } from "./engine/control-policy.ts";
import { publishJsonSync, syncDirectorySync } from "./io.ts";
import {
  isOwnerAlive,
  type Liveness,
  probeProcess,
  processIdentity,
  sameProcess,
} from "./liveness.ts";
import { readPrivateJson } from "./private-json.ts";

export { processIdentity } from "./liveness.ts";

/**
 * A durable record of every agent process group a supervisor launched, one file
 * per run, kept apart from `state.json`. It outlives a supervisor that was
 * killed and a `state.json` that was lost or damaged, so a later start can
 * always tell that an earlier agent still runs, and a halting command can end
 * one, but only when the process is proven to be the one that was launched.
 *
 * Proof is the leader's kernel start time (with the boot and PID namespace it
 * was read in), or, on Linux once the leader is gone, a member of the group
 * that carries this run's id in its environment. A PID alone is never proof.
 */
export interface OwnedRun {
  version: 1;
  runId: string;
  lane: string;
  task: string | null;
  /** Null between the write-ahead record and the launch. */
  pid: number | null;
  identity: string | null;
  launchedAt: string;
}
/** Set in every agent's environment by the supervisor; children inherit it. */
const runIdVariable = "CREWPLANE_RUN_ID";
export const ownedRunsDirectory = (control: string) =>
  join(control, "owned-runs");
const runIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const ownedPath = (control: string, runId: string) => {
  if (!runIdPattern.test(runId)) throw new Error("Invalid run id");
  return join(ownedRunsDirectory(control), `${runId}.json`);
};

/**
 * Synchronous on purpose: the record of a new process must be on its way to
 * disk before the supervisor yields. Both the write-ahead record and the update
 * that adds the PID survive a power loss.
 */
export function recordOwnedRun(control: string, run: OwnedRun): void {
  const directory = ownedRunsDirectory(control);
  const path = ownedPath(control, run.runId);
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (created !== undefined) syncDirectorySync(control);
  publishJsonSync(path, run);
}
/** Called only once the group is proven gone and its outcome is persisted. */
export async function forgetOwnedRun(control: string, runId: string) {
  await unlink(ownedPath(control, runId)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

/** The live processes that carry a run's id in their environment. */
export interface RunProcesses {
  pids: number[];
  groups: Set<number>;
  /**
   * Whether every process of this user could be looked at. False on macOS.
   * Even then a process that cleared its environment is not found.
   */
  complete: boolean;
}
const vanished = (error: unknown) =>
  ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
/** Whether /proc says that a process belongs to another user. */
function foreign(pid: string, proc: string): boolean {
  try {
    const status = readFileSync(`${proc}/${pid}/status`, "utf8");
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    return uid !== undefined && Number(uid) !== process.getuid?.();
  } catch (error) {
    return vanished(error); // Gone, so nothing of ours either.
  }
}
/** Only the marker is looked for; nothing else of an environment is kept. */
export function runProcesses(runId: string, proc = "/proc"): RunProcesses {
  const found: RunProcesses = { pids: [], groups: new Set(), complete: false };
  if (process.platform !== "linux") return found;
  let pids: string[];
  try {
    // Another PID namespace's /proc describes other processes.
    if (readlinkSync(`${proc}/self`) !== String(process.pid)) return found;
    pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  } catch {
    return found;
  }
  // Without PID 1, processes are hidden (hidepid), perhaps one of ours.
  found.complete = pids.includes("1");
  const marker = `${runIdVariable}=${runId}`;
  for (const pid of pids) {
    // PID 1 was there before any run, and sandboxes often make it unreadable.
    if (pid === "1" || Number(pid) === process.pid) continue;
    try {
      const environ = readFileSync(`${proc}/${pid}/environ`, "utf8");
      if (!environ.split("\0").includes(marker)) continue;
      const stat = readFileSync(`${proc}/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      found.pids.push(Number(pid));
      if (Number(fields[2]) > 1) found.groups.add(Number(fields[2]));
    } catch (error) {
      // Unreadable is unknown, not absent.
      if (!vanished(error) && !foreign(pid, proc)) found.complete = false;
    }
  }
  return found;
}

/** `ours`: proven. `unproven`: something is there; it may or may not be ours. */
export type Ownership =
  | { state: "gone" }
  | { state: "ours" | "unproven"; pid: number };
type Probe = (pid: number) => Liveness;

export function inspectOwnedRun(
  run: OwnedRun,
  probe: Probe = probeProcess,
): Ownership {
  if (run.pid === null) {
    // The supervisor died while launching. Without a PID only the marker can
    // tell; with none found the prompt was never sent, so nothing is at work.
    const [group] = runProcesses(run.runId).groups;
    return group === undefined
      ? { state: "gone" }
      : { state: "ours", pid: group };
  }
  const { pid } = run;
  const group = probe(-pid);
  if (group === "dead") return { state: "gone" };
  if (group === "unknown") return { state: "unproven", pid };
  const now = processIdentity(pid);
  if (run.identity !== null && now !== null) {
    // A PID is not reused while its group lives, so proof of another process
    // proves that the group is gone.
    const same = sameProcess(run.identity, now);
    if (same === null) return { state: "unproven", pid };
    return same ? { state: "ours", pid } : { state: "gone" };
  }
  // The leader is gone but its group is not: a group id cannot be reused while
  // it has members, so one marked member proves the whole group.
  return {
    state: runProcesses(run.runId).groups.has(pid) ? "ours" : "unproven",
    pid,
  };
}

/** An agent still running after the supervisor that launched it ended. */
export interface UnsupervisedRun {
  runId: string | null;
  lane: string;
  task: string | null;
  pid: number;
  /** Proven to be the process Crewplane launched; only then may it be ended. */
  verified: boolean;
  startedAt: string | null;
}
export interface RunRecord {
  lane: string;
  task: string | null;
  status?: string;
  runId?: string;
  pid?: number;
  processGroupId?: number;
  startedAt?: string;
}
const validPid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;

function parseOwnedRun(value: unknown, runId: string): OwnedRun | null {
  const run = value as OwnedRun | null;
  return run &&
    typeof run === "object" &&
    run.version === 1 &&
    run.runId === runId &&
    typeof run.lane === "string" &&
    (run.task === null || typeof run.task === "string") &&
    (run.pid === null || validPid(run.pid)) &&
    (run.identity === null || typeof run.identity === "string")
    ? run
    : null;
}
/** Every ownership record; `damaged` holds the paths that cannot be read. */
export function readOwnedRuns(control: string): {
  runs: OwnedRun[];
  damaged: string[];
} {
  const runs: OwnedRun[] = [];
  const damaged: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(ownedRunsDirectory(control));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      damaged.push(ownedRunsDirectory(control));
  }
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    const path = join(ownedRunsDirectory(control), name);
    const read = readPrivateJson(path);
    if (read.kind === "absent") continue;
    const run =
      read.kind === "value"
        ? parseOwnedRun(read.value, name.slice(0, -5))
        : null;
    if (run) runs.push(run);
    else damaged.push(path);
  }
  return { runs, damaged };
}

/**
 * What earlier supervisors left running. Only meaningful when no supervisor
 * owns the control directory. A `state.json` record is consulted for runs with
 * no ownership record (launched by an older release); those are never proven.
 */
export function findUnsupervisedRuns(
  control: string,
  records: Iterable<RunRecord> = [],
  probe: Probe = probeProcess,
): { runs: UnsupervisedRun[]; gone: OwnedRun[]; damaged: string[] } {
  const owned = readOwnedRuns(control);
  const runs: UnsupervisedRun[] = [];
  const gone: OwnedRun[] = [];
  const known = new Set<string>();
  for (const run of owned.runs) {
    if (run.pid !== null) known.add(run.runId);
    const found = inspectOwnedRun(run, probe);
    if (found.state === "gone") gone.push(run);
    else
      runs.push({
        runId: run.runId,
        lane: run.lane,
        task: run.task,
        pid: found.pid,
        verified: found.state === "ours",
        startedAt: run.launchedAt,
      });
  }
  for (const record of records) {
    const pid = record.processGroupId ?? record.pid;
    if (!validPid(pid) || (record.runId && known.has(record.runId))) continue;
    if (runs.some((run) => run.pid === pid)) continue;
    const target = process.platform === "win32" ? pid : -pid;
    if (probe(target) === "dead") continue;
    runs.push({
      runId: record.runId ?? null,
      lane: record.lane,
      task: record.task ?? null,
      pid,
      verified: false,
      startedAt: record.startedAt ?? null,
    });
  }
  return { runs, gone, damaged: owned.damaged };
}

export const endRunsCommand = "crewplane cancel --all true";
const describe = (run: UnsupervisedRun) =>
  `${run.lane}${run.task ? ` on ${run.task}` : ""} (PID ${run.pid})`;
/** Which agents still run and exactly what to do about each kind, or null. */
export function unsupervisedNotice(runs: UnsupervisedRun[]): string | null {
  if (!runs.length) return null;
  const verified = runs.filter((run) => run.verified);
  const unproven = runs.filter((run) => !run.verified);
  const one = runs.length === 1;
  const verb = unproven.length
    ? "may still be"
    : one
      ? "is still"
      : "are still";
  const lines = [
    `${one ? "1 agent" : `${runs.length} agents`} ${verb} running from a supervisor that ended without stopping ${one ? "it" : "them"}: ${runs.map(describe).join(", ")}. No time limit applies to ${one ? "it" : "them"}.`,
  ];
  if (verified.length)
    lines.push(
      `End ${verified.length === 1 ? "it" : "them"} with \`${endRunsCommand}\`.`,
    );
  for (const run of unproven)
    lines.push(
      `PID ${run.pid} cannot be proven to be the agent Crewplane launched, so Crewplane will not signal it. Inspect it (\`ps -o pid,pgid,lstart,command -p ${run.pid}\`): if it is the agent, end it yourself; if it is another program, run \`crewplane recover --ignore-pid ${run.pid}\`.`,
    );
  return lines.join(" ");
}
/** A run that ended, but whose cleanup nobody has confirmed yet. */
export interface UnconfirmedCleanup {
  runId: string;
  lane: string;
  task: string | null;
  /** Live processes that carry the run's id. */
  pids: number[];
  /** False when none found proves nothing (macOS, or unreadable processes). */
  searched: boolean;
}
type EndedRecord = RunRecord & {
  cleanupUnverified?: boolean;
  pauseKind?: string;
};
const lookFor = (record: EndedRecord & { runId: string }) => {
  const { pids, complete } = runProcesses(record.runId);
  return {
    runId: record.runId,
    lane: record.lane,
    task: record.task ?? null,
    pids,
    searched: complete,
  };
};
const hasRun = (r: EndedRecord): r is EndedRecord & { runId: string } =>
  typeof r.runId === "string" && runIdPattern.test(r.runId);
/** What `status` reports for the runs that wait for a cleanup confirmation. */
export const unconfirmedCleanups = (
  records: Iterable<EndedRecord>,
): UnconfirmedCleanup[] =>
  [...records]
    .filter(hasRun)
    .filter((r) => r.cleanupUnverified === true)
    .map(lookFor);
/** What a cleanup confirmation would release while its processes still live. */
export const cleanupsStillAlive = (
  records: Iterable<EndedRecord>,
): UnconfirmedCleanup[] =>
  [...records]
    .filter(hasRun)
    .filter(
      (r) =>
        r.cleanupUnverified === true ||
        (r.status === "paused" && r.pauseKind === "failure"),
    )
    .map(lookFor)
    .filter((r) => r.pids.length > 0);
/** What is known about one such run, and the way on. */
export function cleanupNotice(run: UnconfirmedCleanup): string {
  const who = `${run.lane}${run.task ? ` on ${run.task}` : ""}`;
  const confirm = `\`crewplane retry --lane ${run.lane}${run.task ? ` --task ${run.task}` : ""} --confirm-cleanup true --text NOTE\``;
  const list = run.pids.join(",");
  if (run.pids.length)
    return `The last run of ${who} ended, but ${run.pids.length === 1 ? "a process" : "processes"} it started ${run.pids.length === 1 ? "is" : "are"} still alive and may write to its worktree: PID ${run.pids.join(", ")}. Look (\`ps -o pid,pgid,lstart,command -p ${list}\`), end ${run.pids.length === 1 ? "it" : "them"} (\`kill ${run.pids.join(" ")}\`), then run ${confirm}`;
  const unsure = run.searched
    ? "No live process carries that run's id; one that cleared its environment would not be found"
    : process.platform === "linux"
      ? "Some of your processes could not be checked, so one it started may still be alive"
      : "Crewplane cannot look for the processes it started on this system";
  return `The cleanup after the last run of ${who} is not confirmed. ${unsure}. Check with \`ps -axo pid,pgid,lstart,command\` and look at the worktree, then run ${confirm}`;
}

/** Refuse to go on while an earlier agent may still write. */
export function assertNoUnsupervisedRuns(found: {
  runs: UnsupervisedRun[];
  damaged: string[];
}) {
  const notice = unsupervisedNotice(found.runs);
  if (notice)
    throw new Error(
      `${notice} Nothing was started: two agents could write to one worktree.`,
    );
  if (found.damaged.length)
    throw new Error(
      `Cannot read the record of an earlier agent run: ${found.damaged.join(", ")}. Make sure that no agent of this project still runs, then remove it and retry`,
    );
}

/** The supervisor's state when it can be read and is valid, else null. */
export function usableState(control: string): State | null {
  const read = readPrivateJson(join(control, "state.json"));
  return read.kind === "value" && validState(read.value) ? read.value : null;
}
/** The PID that holds the supervisor lease, if that process may be alive. */
export function leaseHolder(control: string): number | null {
  const lease = readPrivateJson(join(control, "watcher.lock"));
  if (lease.kind !== "value") return null;
  const owner = lease.value as { pid?: number; identity?: unknown } | null;
  return isOwnerAlive(owner) ? (owner?.pid ?? null) : null;
}
/**
 * Every agent that is or may be alive, supervised or not. `doubts` says why
 * the list could be short: no caller may then report that nothing runs.
 */
export function liveAgents(control: string): {
  runs: UnsupervisedRun[];
  doubts: string[];
} {
  const state = usableState(control);
  const found = findUnsupervisedRuns(
    control,
    Object.values(state?.records ?? {}),
  );
  const lost =
    state === null &&
    readPrivateJson(join(control, "state.json")).kind !== "absent";
  return {
    runs: found.runs,
    doubts: [
      ...(lost
        ? [
            `${join(control, "state.json")} cannot be read, so an agent that an older release started would not be listed`,
          ]
        : []),
      ...found.damaged.map(
        (path) => `${path}, the record of an agent run, cannot be read`,
      ),
    ],
  };
}
export const describeRuns = (runs: UnsupervisedRun[]) =>
  runs.map(describe).join(", ");
/**
 * Agents left running by a supervisor that ended without stopping them. Empty
 * while a supervisor owns the directory: its runs are supervised.
 */
export const unsupervisedRunsIn = (control: string): UnsupervisedRun[] =>
  leaseHolder(control) !== null
    ? []
    : findUnsupervisedRuns(
        control,
        Object.values(usableState(control)?.records ?? {}),
      ).runs;
