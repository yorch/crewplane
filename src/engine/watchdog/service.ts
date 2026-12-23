import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  durableMkdir,
  PRIVATE_STATE_MAX_BYTES,
  publishJson,
  readPrivateFile,
} from "../../io.ts";
import { probeDetail } from "../../liveness.ts";
import { ownPidHint, withProcessLock } from "../../process-lock.ts";
import type {
  WatchdogInput,
  WatchdogNotice,
  WatchdogResult,
  WatchdogSettings,
  WatchdogState,
} from "./policy.ts";
import { evaluateWatchdog, recordNudge } from "./policy.ts";
export interface WatchdogOptions {
  directory: string;
  readInput(): Promise<WatchdogInput>;
  settings: WatchdogSettings;
  /** Publishes the notice; resolves to the id of the queued nudge, if any. */
  notify(notice: WatchdogNotice): Promise<string | null>;
  requestRecovery(recovery: "request-restart"): Promise<void>;
  signal: AbortSignal;
  clock?: {
    now(): number;
    sleep(ms: number, signal: AbortSignal): Promise<void>;
  };
}
const systemClock = {
  now: Date.now,
  sleep: async (ms: number, signal: AbortSignal) => {
    await setTimeout(ms, undefined, { signal });
  },
};
const readPrivate = (path: string) =>
  readPrivateFile(path, PRIVATE_STATE_MAX_BYTES, "Invalid watchdog state");
async function atomic(
  path: string,
  value: unknown,
  directoryRoot?: string,
): Promise<void> {
  const data = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(data) > PRIVATE_STATE_MAX_BYTES)
    throw new Error("Watchdog state too large");
  await publishJson(path, value, directoryRoot ? { directoryRoot } : {});
}
async function run(
  options: WatchdogOptions,
  once: boolean,
): Promise<WatchdogResult | null> {
  const clock = options.clock ?? systemClock;
  if (options.signal.aborted) return null;
  await durableMkdir(options.directory);
  const directoryStat = await lstat(options.directory);
  if (
    !directoryStat.isDirectory() ||
    directoryStat.isSymbolicLink() ||
    directoryStat.uid !== process.getuid?.()
  )
    throw new Error("Invalid watchdog directory");
  await chmod(options.directory, 0o700);
  const lease = join(options.directory, "lease");
  const owner = { version: 1, pid: process.pid, identity: randomUUID() };
  const ownerPath = join(lease, "owner.json");
  await withProcessLock(
    join(await realpath(options.directory), "lease-acquire.lock"),
    async () => {
      try {
        await mkdir(lease, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const leaseStat = await lstat(lease);
        if (
          !leaseStat.isDirectory() ||
          leaseStat.isSymbolicLink() ||
          leaseStat.uid !== process.getuid?.() ||
          (leaseStat.mode & 0o077) !== 0
        )
          throw Error("Watchdog lease unavailable");
        const previous = await readPrivate(ownerPath)
          .then(JSON.parse)
          .catch((error: NodeJS.ErrnoException) => {
            // A crash between mkdir and owner publication leaves an ownerless lease.
            if (error.code === "ENOENT") return null;
            throw Error("Watchdog lease unavailable");
          });
        if (previous === null) {
          // Held under lease-acquire.lock: no live starter is mid-publication.
          await rmdir(lease).catch(() => {
            throw Error("Watchdog lease unavailable");
          });
          await mkdir(lease, { mode: 0o700 });
        } else {
          if (
            !Number.isSafeInteger(previous.pid) ||
            previous.pid < 1 ||
            typeof previous.identity !== "string"
          )
            throw Error("Watchdog lease unavailable");
          const owner = probeDetail(previous.pid);
          if (owner.state === "alive")
            throw Error(
              `Watchdog lease unavailable${ownPidHint(previous.pid, lease)}`,
            );
          if (owner.state === "unknown")
            throw Error(`Watchdog lease unavailable (${owner.code})`);
          await unlink(ownerPath);
          await rmdir(lease);
          await mkdir(lease, { mode: 0o700 });
        }
      }
      await atomic(ownerPath, owner, options.directory);
    },
  );
  let ownsLease = false;
  try {
    ownsLease = true;
    let previous: WatchdogState | null = null;
    const latestPath = join(options.directory, "latest.json");
    try {
      const persisted = JSON.parse(await readPrivate(latestPath)) as {
        state: WatchdogState;
      };
      if (!persisted.state) throw new Error("Invalid watchdog state");
      previous = persisted.state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error("Invalid watchdog state");
    }
    let result: WatchdogResult | null = null;
    // Each `start` gets its own startup grace: a supervisor started alongside
    // must not be reported before its first heartbeat. A one-off check keeps
    // the persisted time, or it would never get past its own grace.
    let restarted = !once;
    while (!options.signal.aborted) {
      let input: WatchdogInput;
      try {
        input = await options.readInput();
      } catch {
        throw new Error("Watchdog input unavailable");
      }
      if (options.signal.aborted) break;
      const now = clock.now();
      if (!Number.isFinite(now) || now < 0)
        throw new Error("Invalid watchdog clock");
      if (
        !Number.isFinite(input.now) ||
        input.now < 0 ||
        input.now > now ||
        now - input.now > options.settings.intervalMs
      )
        throw new Error("Watchdog observation time mismatch");
      if (restarted && previous) previous = { ...previous, startedAt: now };
      restarted = false;
      // Snapshot freshness is distinct from evaluation/scheduling time. Keep all
      // observed event timestamps intact, but never schedule from cached input.now.
      result = evaluateWatchdog({ ...input, now }, previous, options.settings);
      // A schedule further ahead than one interval means the wall clock was
      // set back; check now rather than sleep until it catches up.
      const wait = (previous?.nextCheckAt ?? now) - now;
      if (wait > 0 && wait <= options.settings.intervalMs) {
        if (once) return null;
        await clock.sleep(wait, options.signal);
        continue;
      }
      // Persist attempted effects before calling the controller. A crash never resets cooldown/backoff.
      await atomic(latestPath, {
        ...result,
        checkedAt: now,
        nextCheck: result.state.nextCheckAt,
        delivery: "pending",
      });
      previous = result.state;
      let callbackFailed = false;
      if (result.notice && !options.signal.aborted) {
        try {
          const id = await options.notify(structuredClone(result.notice));
          // Only a queued nudge counts; any other is tried again next check.
          if (id && result.notice.nudge) {
            result.state = recordNudge(
              result.state,
              result.notice.nudge,
              id,
              now,
            );
            previous = result.state;
          }
        } catch {
          callbackFailed = true;
        }
      }
      if (result.recovery === "request-restart" && !options.signal.aborted) {
        try {
          await options.requestRecovery("request-restart");
        } catch {
          callbackFailed = true;
        }
      }
      await atomic(latestPath, {
        ...result,
        checkedAt: now,
        nextCheck: result.state.nextCheckAt,
        delivery: callbackFailed
          ? "callback-failed"
          : options.signal.aborted
            ? "aborted"
            : "complete",
      });
      if (once) return result;
      await clock.sleep(
        Math.max(0, (result.state.nextCheckAt ?? clock.now()) - clock.now()),
        options.signal,
      );
    }
    return result;
  } catch (error) {
    if (!options.signal.aborted) throw error;
    return null;
  } finally {
    if (ownsLease) {
      // Cleanup must never mask the run's own result or error.
      try {
        const current = JSON.parse(
          await readFile(ownerPath, "utf8"),
        ) as typeof owner;
        if (current.pid === owner.pid && current.identity === owner.identity) {
          await unlink(ownerPath);
          await rmdir(lease);
        }
      } catch {
        /* a missing or unreadable owner file is left for next-start recovery */
      }
    }
  }
}
export async function startWatchdog(options: WatchdogOptions): Promise<void> {
  await run(options, false);
}
export async function checkWatchdog(
  options: WatchdogOptions,
): Promise<WatchdogResult | null> {
  return await run(options, true);
}
