import { execFileSync } from "node:child_process";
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
      // Another PID namespace's /proc describes other processes.
      if (readlinkSync("/proc/self") !== String(process.pid)) return null;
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

/**
 * Whether two identities read for one PID name the same process. Another start
 * time in the same scope, or any after a reboot, proves that they do not. Null
 * when neither can be proven: another PID namespace says nothing about ours.
 */
export function sameProcess(before: string, now: string): boolean | null {
  if (before === now) return true;
  const scope = (value: string) => value.split("|")[0] ?? "";
  const boot = (value: string) => scope(value).split("/").slice(0, 2).join("/");
  return scope(before) === scope(now) || boot(before) !== boot(now)
    ? false
    : null;
}

let own: string | null = null;
/** This process's identity, for the locks it writes; it never changes. */
export function ownIdentity(): string | null {
  own ??= processIdentity(process.pid);
  return own;
}

/**
 * Liveness of the process that wrote a lock. A PID that now belongs to a
 * process proven to be another one leaves the owner dead. A lock without an
 * identity (an older release's) is judged by its PID alone.
 */
export function probeOwner(owner: {
  pid: number;
  identity?: unknown;
}): Liveness {
  const state = probeProcess(owner.pid);
  if (state === "dead" || typeof owner.identity !== "string") return state;
  const now =
    owner.pid === process.pid ? ownIdentity() : processIdentity(owner.pid);
  return now !== null && sameProcess(owner.identity, now) === false
    ? "dead"
    : state;
}

/**
 * Whether this process ignores SIGHUP, as `nohup` arranges for what it starts.
 * No runtime API tells. Linux lists it in /proc; elsewhere (macOS, whose `ps`
 * does not report it) the C library is asked for the current action. Unknown
 * counts as not ignored: draining on a hangup is the safe answer. Ask before
 * handling SIGHUP: a handler replaces what was inherited.
 */
export async function ignoresHangup(proc = "/proc"): Promise<boolean> {
  try {
    const status = readFileSync(`${proc}/self/status`, "utf8");
    const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(status)?.[1] ?? "";
    // Hexadecimal, signal 1 (SIGHUP) in the lowest bit.
    return (Number.parseInt(mask.slice(-1), 16) & 1) === 1;
  } catch {
    // No /proc.
  }
  try {
    const { dlopen, ptr } = await import("bun:ffi");
    const library = dlopen(
      process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
      { sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" } },
    );
    // Larger than any `struct sigaction`, which starts with the handler.
    const current = new BigUint64Array(32);
    const failed = library.symbols.sigaction(1, null, ptr(current)) !== 0;
    library.close();
    const SIG_IGN = 1n;
    return !failed && current[0] === SIG_IGN;
  } catch {
    return false;
  }
}

/** As `isProcessAlive`, for the owner a lock names. */
export function isOwnerAlive(
  owner: { pid?: number; identity?: unknown } | null,
): boolean {
  return (
    validPid(owner?.pid) &&
    probeOwner({ pid: owner.pid, identity: owner.identity }) !== "dead"
  );
}
