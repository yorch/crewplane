import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ControlLogEntry } from "../contracts.ts";
import { checkControlDirectory } from "../control.ts";
import { syncDirectory } from "../io.ts";

/**
 * Control history: an append-only, size-bounded record of every command
 * outcome, kept beside `state.json` in the private control directory.
 *
 * `state.controlLog` (the latest {@link controlWindow} entries) stays the one
 * authoritative record the supervisor and the live dashboard use. This file is
 * a derived copy that only lets the dashboard page further back. The
 * supervisor appends to it strictly AFTER the outcome is persisted in
 * `state.json` and BEFORE the command file is consumed, so a crash can leave
 * the history behind the state, never ahead of it; the next start (or the next
 * cycle) appends whatever the in-state window holds beyond the history's last
 * sequence. A failed append is counted and surfaced, never thrown: it cannot
 * change an outcome, stall the supervisor or reorder the in-state log.
 *
 * Layout: `control-history.jsonl` (active, 0600, O_APPEND) and at most
 * {@link historyRotated} rotated files `control-history.jsonl.1` (newest) to
 * `.N` (oldest). One JSON object per line, ascending by `seq`, exactly the
 * fields of a `state.controlLog` entry.
 */

/** Entries the supervisor keeps in `state.json`. */
export const controlWindow = 200;
export const historyFileName = "control-history.jsonl";
/** Active file size at which it is rotated (a line never straddles two files). */
export const historyFileBytes = 1024 * 1024;
/** Rotated files kept besides the active one: the on-disk bound is 4 MiB. */
export const historyRotated = 3;
/** A line longer than this is never written (entry fields are bounded far below it). */
export const historyLineBytes = 1024;
/**
 * Entries retained at least: after a rotation the files hold at least
 * `historyRotated` full files of `historyFileBytes`, and a line is at most
 * `historyLineBytes`, so 3 MiB / 1 KiB lines is above this floor. Ordinary
 * entries are about 250 bytes, so about 15,000 are normally retained.
 */
export const historyMinEntries = 2000;
/** Most entries a client should hold (the dashboard's memory bound). */
export const historyClientMax = 2000;

const timeoutMs = 2000;
const retryAfterMs = 30_000;
const probeBytes = 4096;
const chunkBytes = 64 * 1024;
/** Most bytes read from history files for one request, whatever the file sizes. */
export const historyReadBudget = 1024 * 1024;

const name = (index: number) =>
  index === 0 ? historyFileName : `${historyFileName}.${index}`;
const sequence = (value: unknown): number | null => {
  const seq = (value as { seq?: unknown } | null)?.seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0
    ? seq
    : null;
};
const parseLine = (text: string): Record<string, unknown> | null => {
  if (!text.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      sequence(value) !== null
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};
const lineOf = (entry: ControlLogEntry) =>
  `${JSON.stringify({
    id: entry.id,
    seq: entry.seq,
    action: entry.action,
    scope: entry.scope,
    target: entry.target,
    outcome: entry.outcome,
    code: entry.code,
    at: entry.at,
    issuer: entry.issuer,
  })}\n`;

type Handle = Awaited<ReturnType<typeof open>>;
/** The filesystem operations the writer uses; tests inject failures here. */
export interface HistoryIo {
  open: typeof open;
  rename: typeof rename;
  unlink: typeof unlink;
}
const nodeIo: HistoryIo = { open, rename, unlink };

const writeFlags =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;
const readFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const ownedByUs = (uid: number) => {
  const current = process.getuid?.();
  return current === undefined || uid === current;
};
const privateRegular = (info: {
  isFile(): boolean;
  uid: number;
  mode: number;
}) => info.isFile() && ownedByUs(info.uid) && (info.mode & 0o077) === 0;

async function readAt(handle: Handle, position: number, length: number) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** Opens a history file for reading; null when absent or not a private regular file. */
async function openRead(
  directory: string,
  index: number,
): Promise<{ handle: Handle; size: number } | "absent" | "unsafe"> {
  let handle: Handle | undefined;
  try {
    handle = await open(join(directory, name(index)), readFlags);
    const info = await handle.stat();
    if (!privateRegular(info)) {
      await handle.close();
      return "unsafe";
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle?.close().catch(() => {});
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "absent"
      : "unsafe";
  }
}

/**
 * The first parseable line that starts at or after `offset`, looking at most
 * `probeBytes` ahead. A line is complete only when its newline is in view.
 */
async function probe(handle: Handle, size: number, offset: number) {
  const from = Math.max(0, offset - 1);
  const data = await readAt(handle, from, Math.min(probeBytes, size - from));
  let start = 0;
  if (offset > 0) {
    // The byte before `offset` is the first one read: a newline there makes
    // `offset` itself a line start.
    const newline = data.indexOf(10);
    if (newline < 0) return null;
    start = newline + 1;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const end = data.indexOf(10, start);
    if (end < 0) return null;
    const entry = parseLine(data.toString("utf8", start, end));
    if (entry) return { start: from + start, entry };
    start = end + 1;
  }
  return null;
}

/** Start offset of the first line whose sequence is at least `target`, or `size`. */
async function lowerBound(handle: Handle, size: number, target: number) {
  let low = 0;
  let high = size;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const found = await probe(handle, size, middle);
    if (found === null || (sequence(found.entry) as number) >= target)
      high = middle;
    else low = middle + 1;
  }
  const found = await probe(handle, size, low);
  return found?.start ?? size;
}

type Raw = Record<string, unknown>;

/** The last `want` entries before byte `end` with a sequence below `before`, ascending. */
async function readBackward(
  handle: Handle,
  end: number,
  want: number,
  before: number,
  budget: { left: number },
) {
  const found: Raw[] = [];
  let position = end;
  let pending = Buffer.alloc(0);
  while (position > 0 && found.length < want && budget.left > 0) {
    const length = Math.min(chunkBytes, position, budget.left);
    position -= length;
    budget.left -= length;
    const data = Buffer.concat([
      await readAt(handle, position, length),
      pending,
    ]);
    let body = data;
    if (position > 0) {
      const newline = data.indexOf(10);
      if (newline < 0) {
        pending = data.subarray(0, chunkBytes);
        continue;
      }
      pending = data.subarray(0, newline);
      body = data.subarray(newline + 1);
    } else pending = Buffer.alloc(0);
    const lines = body.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0 && found.length < want; i--) {
      const entry = parseLine(lines[i] as string);
      if (entry && (sequence(entry) as number) < before) found.push(entry);
    }
  }
  return found.reverse();
}

/** The first `want` complete entries from byte `from` with a sequence of at least `atLeast`. */
async function readForward(
  handle: Handle,
  size: number,
  from: number,
  want: number,
  atLeast: number,
  budget: { left: number },
) {
  const found: Raw[] = [];
  let position = from;
  let carry = Buffer.alloc(0);
  while (position < size && found.length < want && budget.left > 0) {
    const length = Math.min(chunkBytes, size - position, budget.left);
    const data = Buffer.concat([carry, await readAt(handle, position, length)]);
    position += length;
    budget.left -= length;
    const last = data.lastIndexOf(10);
    if (last < 0) {
      carry = data.subarray(0, chunkBytes);
      continue;
    }
    carry = data.subarray(last + 1);
    for (const text of data.toString("utf8", 0, last).split("\n")) {
      const entry = parseLine(text);
      if (entry && (sequence(entry) as number) >= atLeast) found.push(entry);
      if (found.length >= want) break;
    }
  }
  return found;
}

export interface HistoryRequest {
  /** `before`: the newest `want` entries below `seq`; `after`: the oldest `want` at or above `seq`. */
  mode: "before" | "after";
  seq: number;
  want: number;
}
export interface HistoryRead {
  /** Raw parsed lines, ascending and unique by `seq`; the caller sanitizes. */
  entries: Raw[];
  /** The oldest entry the files hold (its sequence and id identify it). */
  oldest: Raw | null;
  /** False when a history file exists but is unsafe (symlink, wrong owner or mode, not a file). */
  readable: boolean;
}

/**
 * Read-only access for the dashboard. Every read is bounded: a binary search
 * over byte offsets finds the page and at most {@link historyReadBudget} bytes
 * are read, whatever the file sizes (a corrupt or oversized file costs the same
 * as a healthy one). Files are opened without following symlinks and must be
 * regular, owned by this user and without group or other permission bits.
 * Rotation can happen between two file reads: files are read newest to oldest
 * and merged by sequence, so a race shows a duplicate (removed) at worst, and
 * only the oldest file's entries can disappear.
 */
export async function readControlHistory(
  directory: string,
  request: HistoryRequest | null,
): Promise<HistoryRead> {
  const result: HistoryRead = { entries: [], oldest: null, readable: true };
  try {
    if (!checkControlDirectory(directory)) return result;
  } catch {
    return { ...result, readable: false };
  }
  const budget = { left: historyReadBudget };
  const bySeq = new Map<number, Raw>();
  let want = request?.want ?? 0;
  for (let index = 0; index <= historyRotated; index++) {
    const file = await openRead(directory, index);
    if (file === "absent") continue;
    if (file === "unsafe") {
      result.readable = false;
      continue;
    }
    const { handle, size } = file;
    try {
      if (request && want > 0 && budget.left > 0) {
        let entries: Raw[];
        if (request.mode === "before") {
          const end =
            request.seq >= Number.MAX_SAFE_INTEGER
              ? size
              : await lowerBound(handle, size, request.seq);
          entries = await readBackward(handle, end, want, request.seq, budget);
        } else {
          const start = await lowerBound(handle, size, request.seq);
          entries = await readForward(
            handle,
            size,
            start,
            want,
            request.seq,
            budget,
          );
        }
        for (const entry of entries)
          bySeq.set(sequence(entry) as number, entry);
        if (request.mode === "before") want = request.want - bySeq.size;
      }
      // The oldest file holds the oldest entry: later iterations overwrite.
      const head = await probe(handle, size, 0);
      if (head) {
        const seq = sequence(head.entry) as number;
        const held = result.oldest ? (sequence(result.oldest) as number) : null;
        if (held === null || seq < held) result.oldest = head.entry;
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }
  result.entries = [...bySeq.values()].sort(
    (a, b) => (sequence(a) as number) - (sequence(b) as number),
  );
  if (request?.mode === "after")
    result.entries = result.entries.slice(0, request.want);
  return result;
}

export interface HistoryStats {
  failures: number;
  lastFailureAt: string;
  lastCode: string;
}
export interface HistoryWriter {
  /** Reconciles the files with the in-state window; never throws. */
  start(window: readonly ControlLogEntry[], controlSeq: number): Promise<void>;
  /** Appends window entries newer than the history's last sequence; never throws. */
  sync(window: readonly ControlLogEntry[]): Promise<void>;
  /** Failures since this supervisor started, or null when there were none. */
  stats(): HistoryStats | null;
}

/**
 * The supervisor's side. `sync` is the only writer and is single-flight: a call
 * made while an append is still running (or within the retry delay after a
 * failure) returns at once, and the entries are appended later from the
 * in-state window. A call returns within {@link timeoutMs} whatever the
 * filesystem does.
 */
export function createHistoryWriter(
  directory: string,
  options: {
    io?: Partial<HistoryIo>;
    fileBytes?: number;
    rotated?: number;
    /** How long one `sync` may take before it is abandoned (default 2 s). */
    timeoutMs?: number;
    /** Delay before retrying after a failure (default 30 s). */
    retryMs?: number;
    now?: () => number;
    warn?: (message: string) => void;
  } = {},
): HistoryWriter {
  const io = { ...nodeIo, ...options.io };
  const fileBytes = options.fileBytes ?? historyFileBytes;
  const rotated = options.rotated ?? historyRotated;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message) => console.error(message));
  let lastSeq = 0;
  let ready = false;
  let needsNewline = false;
  let busy: Promise<void> | null = null;
  let retryAt = 0;
  let stats: HistoryStats | null = null;
  let knownSeq = 0;

  const fail = (error: unknown) => {
    const code = ((error as NodeJS.ErrnoException)?.code ?? "")
      .toString()
      .replace(/[^A-Z0-9_]/g, "")
      .slice(0, 24);
    const first = stats === null;
    stats = {
      failures: (stats?.failures ?? 0) + 1,
      lastFailureAt: new Date(now()).toISOString(),
      lastCode: code || "ERROR",
    };
    retryAt = now() + (options.retryMs ?? retryAfterMs);
    if (first || stats.failures % 100 === 0)
      warn(
        `Control history append failed (${stats.lastCode}); ${stats.failures} failure${stats.failures === 1 ? "" : "s"} since start. The in-state control log is unaffected.`,
      );
  };

  const rotate = async () => {
    // Renames replace atomically; the oldest file is overwritten by the next.
    for (let index = rotated - 1; index >= 1; index--)
      await io
        .rename(join(directory, name(index)), join(directory, name(index + 1)))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
    if (rotated >= 1)
      await io.rename(join(directory, name(0)), join(directory, name(1)));
    else await io.unlink(join(directory, name(0)));
    await syncDirectory(directory).catch(() => {});
  };

  /** The newest entry's sequence and a sample of ids, from the newest non-empty file. */
  const tail = async () => {
    const ids = new Map<number, string>();
    let last: number | null = null;
    let torn = false;
    for (let index = 0; index <= rotated && last === null; index++) {
      const file = await openRead(directory, index);
      if (file === "absent") continue;
      if (file === "unsafe")
        throw Object.assign(new Error("unsafe"), { code: "UNSAFE" });
      try {
        if (file.size === 0) continue;
        if (index === 0)
          torn = (await readAt(file.handle, file.size - 1, 1))[0] !== 10;
        const entries = await readBackward(
          file.handle,
          file.size,
          historyLineBytes,
          Number.MAX_SAFE_INTEGER,
          { left: 256 * 1024 },
        );
        for (const entry of entries) {
          const seq = sequence(entry) as number;
          ids.set(seq, String(entry.id ?? ""));
          last = Math.max(last ?? 0, seq);
        }
      } finally {
        await file.handle.close().catch(() => {});
      }
    }
    return { last, ids, torn };
  };

  const clear = async () => {
    for (let index = 0; index <= rotated + 1; index++)
      await io
        .unlink(join(directory, name(index)))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
  };

  const append = async (entries: ControlLogEntry[]) => {
    let handle: Handle | undefined;
    let size = 0;
    const openActive = async () => {
      handle = await io.open(join(directory, name(0)), writeFlags, 0o600);
      const info = await handle.stat();
      if (!privateRegular(info))
        throw Object.assign(new Error("unsafe"), { code: "UNSAFE" });
      size = info.size;
    };
    try {
      await openActive();
      for (const entry of entries) {
        const line = Buffer.from(
          `${needsNewline ? "\n" : ""}${lineOf(entry)}`,
          "utf8",
        );
        if (line.length > historyLineBytes + 1)
          throw Object.assign(new Error("long"), { code: "LONG" });
        if (size > 0 && size + line.length > fileBytes) {
          await handle?.close();
          handle = undefined;
          await rotate();
          await openActive();
        }
        needsNewline = true;
        const { bytesWritten } = await (handle as Handle).write(line);
        if (bytesWritten !== line.length)
          throw Object.assign(new Error("short"), { code: "SHORT" });
        needsNewline = false;
        size += line.length;
        lastSeq = entry.seq;
      }
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const run = async (window: readonly ControlLogEntry[]) => {
    try {
      if (!ready) {
        const found = await tail();
        const conflict = window.some((entry) => {
          const id = found.ids.get(entry.seq);
          return id !== undefined && id !== entry.id;
        });
        if (
          found.last !== null &&
          (found.last > Math.max(knownSeq, ...window.map((e) => e.seq)) ||
            conflict)
        ) {
          // A reset state.json starts a new sequence: the old lines would
          // collide with it, so they go (never the in-state log).
          await clear();
          lastSeq = 0;
          needsNewline = false;
        } else {
          lastSeq = found.last ?? 0;
          needsNewline = found.torn;
        }
        ready = true;
      }
      const fresh = window
        .filter((entry) => entry.seq > lastSeq)
        .sort((a, b) => a.seq - b.seq);
      if (fresh.length) await append(fresh);
    } catch (error) {
      fail(error);
    }
  };

  const guarded = (window: readonly ControlLogEntry[]): Promise<void> => {
    if (busy) return Promise.resolve();
    if (now() < retryAt) return Promise.resolve();
    if (ready && !window.some((entry) => entry.seq > lastSeq))
      return Promise.resolve();
    const current = run(window).finally(() => {
      if (busy === current) busy = null;
    });
    busy = current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        fail(Object.assign(new Error("timeout"), { code: "TIMEOUT" }));
        resolve();
      }, options.timeoutMs ?? timeoutMs);
    });
    return Promise.race([current, limit]).finally(() => clearTimeout(timer));
  };

  return {
    start: (window, controlSeq) => {
      knownSeq = Math.max(knownSeq, controlSeq);
      return guarded(window);
    },
    sync: (window) => guarded(window),
    stats: () => stats,
  };
}
