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
/**
 * A line longer than this is never written: the writer skips the entry and
 * counts it (`skipped`), so one oversized entry cannot stall later ones. Ordinary
 * entries are about 200 bytes and every field except `target`, `issuer`, `code`
 * and `action` has a fixed or bounded form, so this is a safety net, not a limit
 * normal use reaches.
 */
export const historyLineBytes = 1024;
/**
 * Entries retained at least: after a rotation the files hold at least
 * `historyRotated` full files of `historyFileBytes`, and a line is at most
 * `historyLineBytes` (newline included: 1,025 bytes), so 3 MiB / 1,025 bytes is
 * about 3,069 entries, above this floor. Ordinary entries are about 200 bytes,
 * so about 15,000 are normally retained.
 */
export const historyMinEntries = 2000;
/** Most entries a client should hold (the dashboard's memory bound). */
export const historyClientMax = 2000;

const timeoutMs = 2000;
const retryAfterMs = 30_000;
const probeBytes = 4096;
const chunkBytes = 64 * 1024;
/** A line longer than this is dropped when reading, never truncated. */
const lineLimit = 64 * 1024;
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
/** A regular file of ours, private, and not a hard link to some other file. */
const privateRegular = (info: {
  isFile(): boolean;
  uid: number;
  mode: number;
  nlink: number;
}) =>
  info.isFile() &&
  info.nlink === 1 &&
  ownedByUs(info.uid) &&
  (info.mode & 0o077) === 0;
/** Open errors that mean the path is not a plain file we may use (not a transient fault). */
const unsafeCodes = new Set(["ELOOP", "ENOTDIR", "EISDIR", "ENXIO", "EMLINK"]);

async function readAt(handle: Handle, position: number, length: number) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** Opens a history file for reading; null when absent or not a private regular file. */
async function openRead(
  directory: string,
  index: number,
  opener: typeof open = open,
): Promise<
  | { handle: Handle; size: number }
  | "absent"
  | "unsafe"
  | { failed: NodeJS.ErrnoException }
> {
  let handle: Handle | undefined;
  try {
    handle = await opener(join(directory, name(index)), readFlags);
    const info = await handle.stat();
    if (!privateRegular(info)) {
      await handle.close();
      return "unsafe";
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle?.close().catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "absent";
    // A failed check is unsafe; EMFILE, EIO, EACCES and the like are transient
    // faults whose answer is unknown, never "the file is unsafe".
    return unsafeCodes.has(code ?? "")
      ? "unsafe"
      : { failed: error as NodeJS.ErrnoException };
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
  // Inside a line longer than the bound whose end was already discarded: its
  // head fragment must never be read as a line of its own.
  let dropping = false;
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
        // An over-long line is dropped as a whole, never truncated.
        if (dropping || data.length > lineLimit) {
          dropping = true;
          pending = Buffer.alloc(0);
        } else pending = data;
        continue;
      }
      pending = data.subarray(0, newline);
      body = data.subarray(newline + 1);
    } else pending = Buffer.alloc(0);
    const lines = body.toString("utf8").split("\n");
    if (dropping) {
      // The last fragment is the head of the dropped line.
      lines.pop();
      dropping = false;
    }
    for (let i = lines.length - 1; i >= 0 && found.length < want; i--) {
      if (Buffer.byteLength(lines[i] as string) > lineLimit) continue;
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
  // Inside a line longer than the bound: its remainder is skipped to the newline.
  let dropping = false;
  while (position < size && found.length < want && budget.left > 0) {
    const length = Math.min(chunkBytes, size - position, budget.left);
    const data = Buffer.concat([carry, await readAt(handle, position, length)]);
    position += length;
    budget.left -= length;
    const last = data.lastIndexOf(10);
    if (last < 0) {
      if (dropping || data.length > lineLimit) {
        dropping = true;
        carry = Buffer.alloc(0);
      } else carry = data;
      continue;
    }
    carry = data.subarray(last + 1);
    const texts = data.toString("utf8", 0, last).split("\n");
    if (dropping) {
      // The first fragment is the end of the dropped line.
      texts.shift();
      dropping = false;
    }
    for (const text of texts) {
      if (Buffer.byteLength(text) > lineLimit) continue;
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
  /** False when a history file exists but is unsafe (symlink, wrong owner or mode, hard link, not a file) or could not be read. */
  readable: boolean;
  /**
   * True when a transient fault (EMFILE, EIO, EACCES...) means what the files
   * hold is not known: older entries are neither present nor gone. Never
   * set for a failed safety check.
   */
  unknown: boolean;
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
  /** The open call (tests inject transient faults here). */
  opener: typeof open = open,
): Promise<HistoryRead> {
  const result: HistoryRead = {
    entries: [],
    oldest: null,
    readable: true,
    unknown: false,
  };
  try {
    if (!checkControlDirectory(directory)) return result;
  } catch (error) {
    // A failed check is an Error without an errno; an lstat fault (EIO, ...) has one.
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      ...result,
      readable: false,
      unknown: typeof code === "string" && /^E[A-Z0-9]+$/.test(code),
    };
  }
  const budget = { left: historyReadBudget };
  const bySeq = new Map<number, Raw>();
  let want = request?.want ?? 0;
  for (let index = 0; index <= historyRotated; index++) {
    const file = await openRead(directory, index, opener);
    if (file === "absent") continue;
    if (file === "unsafe") {
      result.readable = false;
      continue;
    }
    if ("failed" in file) {
      result.readable = false;
      result.unknown = true;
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
    } catch {
      result.readable = false;
      result.unknown = true;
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
  /** Entries never written because their line exceeded {@link historyLineBytes}. */
  skipped: number;
  lastFailureAt: string;
  lastCode: string;
}
export interface HistoryWriter {
  /** Reconciles the files with the in-state window; never throws. */
  start(window: readonly ControlLogEntry[], controlSeq: number): Promise<void>;
  /** Appends window entries newer than the history's last sequence; never throws. */
  sync(window: readonly ControlLogEntry[]): Promise<void>;
  /** Failures and skipped entries since this supervisor started, or null when there were none. */
  stats(): HistoryStats | null;
  /**
   * Waits for an append still running, at most `ms` (default 3 s), so an
   * abandoned (timed-out) append cannot outlive the ownership lease. Never throws.
   */
  settled(ms?: number): Promise<void>;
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
      skipped: stats?.skipped ?? 0,
      lastFailureAt: new Date(now()).toISOString(),
      lastCode: code || "ERROR",
    };
    retryAt = now() + (options.retryMs ?? retryAfterMs);
    if (first || stats.failures % 100 === 0)
      warn(
        `Control history append failed (${stats.lastCode}); ${stats.failures} failure${stats.failures === 1 ? "" : "s"} since start. The in-state control log is unaffected.`,
      );
  };

  /** An entry that can never fit a line: counted, never retried, never blocking later ones. */
  const skip = () => {
    const first = stats === null;
    stats = {
      failures: stats?.failures ?? 0,
      skipped: (stats?.skipped ?? 0) + 1,
      lastFailureAt: new Date(now()).toISOString(),
      lastCode: "LONG",
    };
    if (first)
      warn(
        "Control history skipped an entry too long to record; later entries are unaffected. The in-state control log is unaffected.",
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
    // Newest file first; older files only add ids (lineage evidence) until a
    // full sample is held.
    for (
      let index = 0;
      index <= rotated && ids.size < historyLineBytes;
      index++
    ) {
      const file = await openRead(directory, index);
      if (file === "absent") continue;
      if (file === "unsafe")
        throw Object.assign(new Error("unsafe"), { code: "UNSAFE" });
      if ("failed" in file) throw file.failed;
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

  const tempName = `${historyFileName}.tmp`;
  /** Atomically replaces `target` with `content` (temp file in the same directory, then rename). */
  const replaceFile = async (target: string, content: string) => {
    const temp = join(directory, tempName);
    // A planted temp name (even a symlink) is unlinked, never followed.
    await io.unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const handle = await io.open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close().catch(() => {});
    }
    await io.rename(temp, target);
  };

  /**
   * A restored older state.json whose lines are all still in the history:
   * drops only the lines beyond `limit`, oldest file first, each file replaced
   * atomically (or unlinked when nothing of it remains). A crash between steps
   * leaves a prefix-consistent set that the next start finishes. Returns false
   * when a file is implausibly large (the caller then clears).
   */
  const dropAfter = async (limit: number) => {
    for (let index = rotated; index >= 0; index--) {
      const file = await openRead(directory, index);
      if (file === "absent") continue;
      if (file === "unsafe")
        throw Object.assign(new Error("unsafe"), { code: "UNSAFE" });
      if ("failed" in file) throw file.failed;
      let text: string;
      try {
        if (file.size > fileBytes * 2) return false;
        const data = await readAt(file.handle, 0, file.size);
        if (data.length !== file.size)
          throw Object.assign(new Error("short"), { code: "SHORT" });
        text = data.toString("utf8");
      } finally {
        await file.handle.close().catch(() => {});
      }
      const lines = text
        .split("\n")
        .filter((line) => Buffer.byteLength(line) <= lineLimit);
      const parsed = lines.map(parseLine);
      const beyond = (entry: Raw | null) =>
        entry !== null && (sequence(entry) as number) > limit;
      if (!parsed.some(beyond)) continue;
      const kept = lines.filter((_, i) => {
        const entry = parsed[i] as Raw | null;
        return entry !== null && !beyond(entry);
      });
      const target = join(directory, name(index));
      if (kept.length === 0)
        await io.unlink(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      else await replaceFile(target, kept.map((line) => `${line}\n`).join(""));
    }
    await syncDirectory(directory).catch(() => {});
    return true;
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
        const body = lineOf(entry);
        if (Buffer.byteLength(body) > historyLineBytes + 1) {
          // Never retried and never blocking: later entries still append.
          skip();
          lastSeq = entry.seq;
          continue;
        }
        const line = Buffer.from(`${needsNewline ? "\n" : ""}${body}`, "utf8");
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
        // A temp file left by a crash during a rewrite (unlinks the name only).
        await io.unlink(join(directory, tempName)).catch(() => {});
        let found = await tail();
        const limit = Math.max(knownSeq, ...window.map((e) => e.seq));
        const conflict = window.some((entry) => {
          const id = found.ids.get(entry.seq);
          return id !== undefined && id !== entry.id;
        });
        if (found.last !== null && (found.last > limit || conflict)) {
          // Lines beyond the state with ids that match the in-state window are
          // the same history seen from an older backup: only the lines beyond
          // it go. Anything else (an id conflict, a fresh state, no overlap
          // to verify) is a reset state.json starting a new sequence: the old
          // lines would collide with it, so they all go (never the in-state log).
          const sameLineage =
            !conflict &&
            window.some((entry) => found.ids.get(entry.seq) === entry.id);
          if (sameLineage && (await dropAfter(limit))) found = await tail();
          else {
            await clear();
            found = { last: null, ids: new Map(), torn: false };
          }
        }
        lastSeq = found.last ?? 0;
        needsNewline = found.torn;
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
    settled: async (ms = 3000) => {
      const pending = busy;
      if (!pending) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
