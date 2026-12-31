import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  open,
  readdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { durableMkdir } from "./io.ts";
import { isOwnerAlive, ownIdentity } from "./liveness.ts";
import { printablePath } from "./project.ts";

interface Owner {
  pid: number;
  token: string;
  /** Tells this process from a later one with its PID; absent in old locks. */
  identity?: string;
}
/** What a lock file holds about the process that writes it. */
export function lockOwner(): Owner {
  const identity = ownIdentity();
  return {
    pid: process.pid,
    token: randomUUID(),
    ...(identity === null ? {} : { identity }),
  };
}
/**
 * Publish a complete lock file atomically, so that neither a reader nor a full
 * disk ever leaves an empty one behind. Fails with EEXIST when it is taken.
 */
export async function publishLock(path: string, owner: Owner) {
  const temp = `${path}.${owner.token}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(owner), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    await link(temp, path);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
/**
 * Why a lock naming our own PID is refused rather than recovered: another
 * container sharing the directory has its own PID 1, so an equal PID never
 * proves that the owner is gone. Only a person can tell the two apart.
 */
export const ownPidHint = (pid: number, path: string) =>
  pid === process.pid
    ? `; that is also this process's own PID, so the owner may be another container or an earlier run of this one. Only if nothing else uses this directory, remove ${path} and start again`
    : "";
async function owner(path: string): Promise<Owner | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // O_NONBLOCK: a FIFO planted at the path must not block the open.
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size > 8192 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    )
      throw Error("Unsafe process lock");
    const value = JSON.parse(await handle.readFile("utf8")) as Owner;
    if (
      !Number.isSafeInteger(value.pid) ||
      value.pid < 1 ||
      typeof value.token !== "string" ||
      !/^[a-f0-9-]{36}$/.test(value.token)
    )
      throw Error("Invalid process lock");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    await handle?.close();
  }
}
/** Remove temp publications orphaned by a crash; young ones may be in flight. */
export async function sweepOrphans(path: string, now = Date.now()) {
  const prefix = `${basename(path)}.`;
  for (const name of await readdir(dirname(path)).catch(() => [] as string[])) {
    if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
    const file = join(dirname(path), name);
    const info = await stat(file).catch(() => null);
    if (info !== null && now - info.mtimeMs >= 60_000)
      await unlink(file).catch(() => undefined);
  }
}
/** Cross-process exclusion; recover only a verifiably dead owner, never by age. */
export async function withProcessLock<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  path = resolve(path);
  // Callers pass resolved paths, so an operator's own symlinks (HOME, a state
  // base, the project) never get here: one that does appeared afterwards, and
  // following it could move the lock away from where others look for it.
  let current = "/";
  for (const part of dirname(path).split("/").filter(Boolean)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw Error(
          `Unsafe lock ancestor: ${printablePath(current)} is a symbolic link that appeared while this command was running, so the lock is refused. If you put the link there, stop every Crewplane process of this project and run the command again; if not, find out what created it first`,
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await durableMkdir(dirname(path));
  const lease = lockOwner(),
    deadline = Date.now() + 10000;
  try {
    await acquireLock(path, lease, deadline);
    return await operation();
  } finally {
    try {
      if ((await owner(path))?.token === lease.token) await unlink(path);
    } catch {
      /* Release is best-effort; it must not mask the operation result or error. */
    }
  }
}
/** What to do about a recovery file that a crash left behind, if there is one. */
async function interrupted(recovery: string): Promise<string> {
  if (!(await lstat(recovery).catch(() => null))) return "";
  return `; an earlier recovery of this lock was interrupted. If no other Crewplane command is running, remove ${recovery} and retry`;
}
async function acquireLock(path: string, lease: Owner, deadline: number) {
  const recovery = `${path}.recovery`;
  // Reading an identity can start a process (`ps`), so a waiter compares each
  // owner's once and then only asks whether its PID is still there.
  let judged = { token: "", gone: false };
  const gone = (owner: Owner) => {
    if (judged.token !== owner.token)
      judged = { token: owner.token, gone: !isOwnerAlive(owner) };
    return judged.gone || !isOwnerAlive({ pid: owner.pid });
  };
  while (true) {
    try {
      await publishLock(path, lease);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let previous: Owner | null = null;
    try {
      previous = await owner(path);
    } catch {
      /* A just-created owner file may not be flushed yet. Never remove unverified data. */
    }
    if (previous && gone(previous)) {
      let recovering = false;
      try {
        await publishLock(recovery, lease);
        recovering = true;
        const latest = await owner(path);
        if (latest?.token === previous.token && !isOwnerAlive(latest)) {
          await unlink(path);
          await sweepOrphans(path);
        }
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" &&
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        )
          throw error;
      } finally {
        if (recovering) await unlink(recovery);
      }
    }
    if (Date.now() >= deadline)
      throw Error(
        `Process lock unavailable; inspect ownership before retry: ${path}${previous ? ownPidHint(previous.pid, path) : ""}${await interrupted(recovery)}`,
      );
    await delay(10);
  }
}
