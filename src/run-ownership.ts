import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import type { State } from "./contracts.ts";
import { validState } from "./engine/control-policy.ts";
import { isProcessAlive, type Liveness, probeProcess } from "./liveness.ts";
import { readPrivateJson } from "./private-json.ts";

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
 * disk before the supervisor yields. The write-ahead record is durable; the
 * update that adds the PID is backed by `state.json`, saved right after it.
 */
export function recordOwnedRun(control: string, run: OwnedRun): void {
  const directory = ownedRunsDirectory(control);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = ownedPath(control, run.runId);
  const temporary = `${path}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify(run)}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  renameSync(temporary, path);
}
/** Called only once the group is proven gone and its outcome is persisted. */
export async function forgetOwnedRun(control: string, runId: string) {
  await unlink(ownedPath(control, runId)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

/** Where a PID means something: this boot and, on Linux, this PID namespace. */
function pidScope(): string {
  if (process.platform !== "linux") return process.platform;
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return `linux/${boot}/${readlinkSync("/proc/self/ns/pid")}`;
}
/**
 * What tells one process from a later one with the same PID, or null when it
 * cannot be read. Fields are separated by `|`: scope, then start time.
 */
export function processIdentity(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return ticks ? `${pidScope()}|${ticks}` : null;
    }
    // By its fixed path: proof must not depend on, or be faked through, PATH.
    const started = execFileSync(
      "/bin/ps",
      ["-o", "lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        env: { LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      },
    ).trim();
    return started ? `${pidScope()}|${started}` : null;
  } catch {
    return null;
  }
}

/** Process groups with a member that carries this run's id (Linux only). */
function markedGroups(runId: string): Set<number> {
  const groups = new Set<number>();
  if (process.platform !== "linux") return groups;
  const marker = `${runIdVariable}=${runId}`;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (
        !readFileSync(`/proc/${name}/environ`, "utf8")
          .split("\0")
          .includes(marker)
      )
        continue;
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) > 1) groups.add(Number(fields[2]));
    } catch {
      /* gone meanwhile, or another user's process */
    }
  }
  return groups;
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
    const [group] = markedGroups(run.runId);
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
    if (now === run.identity) return { state: "ours", pid };
    // A PID is not reused while its group lives, so another start time in the
    // same scope (or any after a reboot) proves that the group is gone. In
    // another PID namespace it proves nothing.
    const [scope = "", before = ""] = [now, run.identity].map(
      (value) => value.split("|")[0],
    );
    const boot = (value: string) => value.split("/").slice(0, 2).join("/");
    return scope === before || boot(scope) !== boot(before)
      ? { state: "gone" }
      : { state: "unproven", pid };
  }
  // The leader is gone but its group is not: a group id cannot be reused while
  // it has members, so one marked member proves the whole group.
  return { state: markedGroups(run.runId).has(pid) ? "ours" : "unproven", pid };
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
/** Whether the supervisor lease names a process that may be alive. */
function supervised(control: string): boolean {
  const lease = readPrivateJson(join(control, "watcher.lock"));
  return (
    lease.kind === "value" &&
    isProcessAlive((lease.value as { pid?: number } | null)?.pid)
  );
}
/**
 * Agents left running by a supervisor that ended without stopping them. Empty
 * while a supervisor owns the directory: its runs are supervised.
 */
export const unsupervisedRunsIn = (control: string): UnsupervisedRun[] =>
  supervised(control)
    ? []
    : findUnsupervisedRuns(
        control,
        Object.values(usableState(control)?.records ?? {}),
      ).runs;
