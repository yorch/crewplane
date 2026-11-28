import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../../contracts.ts";
import {
  compareMessages,
  cutText,
  MESSAGE_FILE_MAX,
  MESSAGE_FULL_MAX,
  MESSAGE_TEXT_MAX,
  projectMessage,
} from "./message-window.ts";

/**
 * Reads the board's message files for `GET /api/messages`.
 *
 * The board stores one JSON file per message, so there is no index: any read
 * of older history is a read of every file (the snapshot already pays this on
 * each recompute). To keep paging requests from repeating it:
 *
 * - at most ONE full read runs at a time (single flight; the decision to start
 *   and the start happen in one synchronous step, so two never overlap). A
 *   request that finds the directory changed while a read runs waits for the
 *   one follow-up read that starts the moment it ends; every later waiter
 *   shares that follow-up, so a board that changes constantly never has
 *   overlapping reads or queued work beyond one running and one waiting. A
 *   full read opens at most `concurrency` (256) files at once, and
 *   `readMessage` at most 8 more, so never more than 264 files at once.
 * - the parsed, sorted list is cached. The change signal is the messages
 *   directory itself (nanosecond mtime/ctime, size, inode), which changes
 *   whenever a message file is added or removed; a cached list is released
 *   after `ttlMs` (by a timer, not only on the next request), and a list read
 *   while the directory had changed within `settleMs` is never trusted past
 *   that instant (a coarse file system clock could otherwise hide a later
 *   write). Messages are write-once, so a file never changes in place.
 * - a file is skipped only when it is gone (ENOENT), a symlink, not a regular
 *   file, over 1 MiB, not JSON or not a message. Any other failure (too many
 *   open files, I/O or permission errors) fails the whole read with
 *   `ReadFailed`; a partial list is never returned or cached.
 * - the cached list has a byte budget: when the estimate passes it, the text
 *   it keeps is shortened (flagged `textTruncated`); `readMessage` still
 *   returns the whole body from its file.
 */
export interface MessageFs {
  readdir: typeof readdir;
  stat: typeof stat;
  open: typeof open;
}
export interface MessageReaderOptions {
  ttlMs?: number;
  settleMs?: number;
  /** How long one request waits for a (re)load before answering "still loading". */
  budgetMs?: number;
  /** Files read at once during one load. */
  concurrency?: number;
  /** Estimated bytes the cached list may hold before its text is shortened. */
  cacheBudgetBytes?: number;
  now?: () => number;
  /** File system calls (tests count them and inject failures). */
  fs?: Partial<MessageFs>;
}
export class StillLoading extends Error {
  constructor() {
    super("Message history is still loading");
  }
}
/** The history could not be read completely (never carries the cause). */
export class ReadFailed extends Error {
  constructor() {
    super("Message history could not be read");
  }
}

/** Longest text kept per message as the cache fills (each step flags `textTruncated`). */
const CACHE_TEXT_STEPS = [MESSAGE_TEXT_MAX, 4000, 1000, 300];
export const CACHE_BUDGET_BYTES = 64 * 1024 * 1024;
const estimate = (m: Message) => m.text.length * 2 + 500;

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
/** A file that is simply not there (or, for O_NOFOLLOW, is a link): not an error. */
const gone = (error: unknown) =>
  ["ENOENT", "ELOOP", "EMLINK"].includes(code(error) ?? "");

async function readOne(
  fs: MessageFs,
  path: string,
  max: number,
): Promise<Message | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let raw: string;
  try {
    handle = await fs.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > MESSAGE_FILE_MAX) return null;
    raw = await handle.readFile("utf8");
  } catch (error) {
    if (gone(error)) return null;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
  try {
    return projectMessage(JSON.parse(raw), max);
  } catch {
    return null; // not JSON: skipped by design
  }
}

export function createMessageReader(
  store: string,
  options: MessageReaderOptions = {},
) {
  const ttlMs = options.ttlMs ?? 10_000;
  const settleMs = options.settleMs ?? 2_000;
  const budgetMs = options.budgetMs ?? 10_000;
  const concurrency = options.concurrency ?? 256;
  const cacheBudget = options.cacheBudgetBytes ?? CACHE_BUDGET_BYTES;
  const now = options.now ?? Date.now;
  const fs: MessageFs = {
    readdir: options.fs?.readdir ?? readdir,
    stat: options.fs?.stat ?? stat,
    open: options.fs?.open ?? open,
  };
  const directory = join(store, "messages");
  type Cached = { signature: string; loadedAt: number; list: Message[] };
  let cached: Cached | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  /** The one running read, and the one follow-up waiting for it. */
  let running: { signature: string; promise: Promise<Message[]> } | null = null;
  let queued: {
    promise: Promise<Message[]>;
    signature: string;
    resolve: (list: Message[]) => void;
    reject: (error: unknown) => void;
  } | null = null;

  const signatureOf = async () => {
    try {
      const info = await fs.stat(directory, { bigint: true });
      return {
        signature: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
        mtimeMs: Number(info.mtimeNs / 1_000_000n),
      };
    } catch (error) {
      if (code(error) === "ENOENT") return { signature: "none", mtimeMs: 0 };
      throw new ReadFailed();
    }
  };

  async function load(signature: string): Promise<Message[]> {
    const startedAt = now();
    let names: string[];
    try {
      names = (await fs.readdir(directory)).filter((name) =>
        /^[a-f0-9-]{36}\.json$/.test(name),
      );
    } catch (error) {
      if (code(error) === "ENOENT") names = [];
      else throw new ReadFailed();
    }
    const list: Message[] = [];
    let next = 0;
    let failed = false;
    let step = 0;
    let bytes = 0;
    const shrink = () => {
      while (bytes > cacheBudget && step < CACHE_TEXT_STEPS.length - 1) {
        step += 1;
        const cap = CACHE_TEXT_STEPS[step] as number;
        bytes = 0;
        for (const m of list) {
          if (m.text.length > cap) {
            m.text = cutText(m.text, cap);
            m.textTruncated = true;
          }
          bytes += estimate(m);
        }
      }
    };
    const worker = async () => {
      while (!failed && next < names.length) {
        const name = names[next++] as string;
        try {
          const message = await readOne(
            fs,
            join(directory, name),
            CACHE_TEXT_STEPS[step] as number,
          );
          if (!message) continue;
          list.push(message);
          bytes += estimate(message);
          if (bytes > cacheBudget) shrink();
        } catch {
          failed = true; // stop the others from opening more files
          throw new ReadFailed();
        }
      }
    };
    // Wait for every worker even after a failure: no file may still be open
    // when the next read starts.
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, names.length) }, worker),
    );
    if (settled.some((result) => result.status === "rejected"))
      throw new ReadFailed();
    list.sort(compareMessages);
    if (!disposed) {
      const mine: Cached = { signature, loadedAt: startedAt, list };
      cached = mine;
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        if (cached === mine) cached = null;
      }, ttlMs);
      releaseTimer.unref?.();
    }
    return list;
  }

  /**
   * Starts the one running read. Everything here is synchronous: `running` is
   * set in the same turn that decides to start, and when the read ends the
   * waiting follow-up (if any) starts in the same turn that clears `running`,
   * so there is never a moment with no read running and a request free to
   * start a second one beside the follow-up.
   */
  function begin(signature: string): Promise<Message[]> {
    const promise = load(signature);
    const entry = { signature, promise };
    running = entry;
    const finish = () => {
      if (running !== entry) return;
      running = null;
      const waiting = queued;
      queued = null;
      if (waiting)
        begin(waiting.signature).then(waiting.resolve, waiting.reject);
    };
    promise.then(finish, finish);
    return promise;
  }
  /**
   * The follow-up: shared by every request that arrives while another read
   * runs. It starts the moment the running read ends, with the newest
   * directory signature a waiter saw (the read itself starts later, so its
   * content is at least that new; a stale signature would only cost a reload).
   */
  function followUp(signature: string): Promise<Message[]> {
    if (queued) {
      queued.signature = signature;
      return queued.promise;
    }
    let resolve!: (list: Message[]) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Message[]>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    // Every waiter may time out: the shared promise must never be unhandled.
    promise.catch(() => undefined);
    queued = { promise, signature, resolve, reject };
    return promise;
  }

  /** At most this many `readMessage` reads at once (a slot is handed over, never freed and retaken). */
  const SINGLES = 8;
  let singles = 0;
  const waiting: (() => void)[] = [];

  return {
    /** The whole board's messages in board order; the cached list is shared, never mutate it. */
    async read(): Promise<Message[]> {
      const { signature, mtimeMs } = await signatureOf();
      if (
        cached &&
        cached.signature === signature &&
        now() - cached.loadedAt < ttlMs &&
        cached.loadedAt - mtimeMs >= settleMs
      )
        return cached.list;
      let pending: Promise<Message[]>;
      if (!running) pending = begin(signature);
      else if (running.signature === signature) pending = running.promise;
      else pending = followUp(signature);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new StillLoading()), budgetMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    /** One message with its text up to MESSAGE_FULL_MAX; null when it is not there. */
    async readMessage(id: string): Promise<Message | null> {
      // A waiter is woken holding the slot its predecessor gave up: nothing
      // can slip in between and take it, so the limit is never exceeded.
      if (singles >= SINGLES) await new Promise<void>((go) => waiting.push(go));
      else singles += 1;
      try {
        const message = await readOne(
          fs,
          join(directory, `${id}.json`),
          MESSAGE_FULL_MAX,
        );
        return message?.id === id ? message : null;
      } catch {
        throw new ReadFailed();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else singles -= 1;
      }
    },
    /** Drops the cached list (the server is closing). */
    dispose() {
      disposed = true;
      cached = null;
      clearTimeout(releaseTimer);
    },
    /** Whether a list is currently held (tests). */
    holding: () => cached !== null,
  };
}
