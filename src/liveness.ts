import { readdirSync, readFileSync, readlinkSync } from "node:fs";

/**
 * Process liveness via signal 0. The probe never delivers a signal.
 *
 * Rule: only ESRCH proves the process (or group, for a negative pid) is gone.
 * EPERM means something exists that we may not signal, which proves neither
 * that it is ours nor that it is dead, so it is "unknown", like any other
 * failure. Safety callers compare against "dead" and therefore treat unknown
 * as possibly alive; monitors surface it as unknown/stale rather than alive.
 *
 * One refinement, for groups on Linux only: signal 0 also succeeds while a
 * group holds nothing but zombies its parent has not reaped, which can outlast
 * every cleanup grace. Zombies cannot write, so `probeProcess` reports such a
 * group dead, but only on positive proof from /proc (see `onlyZombies`).
 */
export type Liveness = "alive" | "dead" | "unknown";

/** The probe outcome with the errno code (never a path) of a failed signal 0. */
export function probeDetail(pid: number): {
  state: Liveness;
  code: string | null;
} {
  try {
    process.kill(pid, 0);
    return { state: "alive", code: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
    return { state: code === "ESRCH" ? "dead" : "unknown", code };
  }
}

/**
 * The group's members if every one is a fully exited zombie; null on any doubt.
 * A thread-group leader also reads as Z while its other threads still run, so
 * the thread count must be down to the zombie itself.
 */
function zombieMembers(group: number, proc: string): string | null {
  // Another PID namespace's /proc, or one that hides other users' processes
  // (hidepid), cannot prove anything about this group.
  if (readlinkSync(`${proc}/self`) !== String(process.pid)) return null;
  const pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  if (!pids.includes("1")) return null;
  const members: string[] = [];
  // The leader first: a live group is usually settled by one read.
  pids.sort((a, b) => Number(b === `${group}`) - Number(a === `${group}`));
  for (const pid of pids) {
    // A process that vanished mid-scan throws: it may have left a child behind.
    const stat = readFileSync(`${proc}/${pid}/stat`, "utf8");
    // The command name may itself contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) !== group) continue;
    if (!/^[ZXx]$/.test(fields[0] ?? "") || !(Number(fields[17]) <= 1))
      return null;
    members.push(pid);
  }
  return members.length ? members.sort().join() : null;
}

/** True only when two consecutive scans prove the same all-zombie membership. */
export function onlyZombies(group: number, proc = "/proc"): boolean {
  if (process.platform !== "linux") return false;
  try {
    const first = zombieMembers(group, proc);
    return first !== null && zombieMembers(group, proc) === first;
  } catch {
    return false;
  }
}

export function probeProcess(pid: number): Liveness {
  const { state } = probeDetail(pid);
  return state === "alive" && pid < -1 && onlyZombies(-pid) ? "dead" : state;
}

/** Positive, safe-integer pids only: 0 and negatives address process groups. */
export const validPid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 1;

/** Conservative: unknown counts as alive; only a definite ESRCH, or an invalid pid, is not. */
export function isProcessAlive(pid: number | undefined): boolean {
  return validPid(pid) && probeProcess(pid) !== "dead";
}
