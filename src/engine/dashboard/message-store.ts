import { constants, type Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../../contracts.ts";
import {
  compareMessages,
  cutText,
  MESSAGE_FULL_MAX,
  MESSAGE_TEXT_MAX,
  projectMessage,
  readableMessageFile,
} from "./message-window.ts";
import { isUuid } from "./sanitize.ts";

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
 *   file, over 1 MiB (by its size in bytes), not named `<id>.json` for its own
 *   id, not JSON or not a message (the one rule is `readableMessageFile`, shared
 *   with the snapshot). A skipped file that is an answer still counts as one for
 *   the open filter (`answersNotListed`), as it does for core. Any other failure (too many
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

/** Largest unreadable file still opened, only to learn which question it answers. */
const ANSWER_PROBE_MAX = 16 * 1024 * 1024;

const isMessageFile = (name: string) =>
  name.endsWith(".json") && isUuid(name.slice(0, -".json".length));

/** The id a record answers (`kind: "answer"`, `replyTo`), whatever else is wrong with it. */
function answerOf(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { kind, replyTo } = raw as Record<string, unknown>;
  return kind === "answer" && typeof replyTo === "string" && isUuid(replyTo)
    ? replyTo
    : null;
}

/**
 * A file the dashboard does not read as a message (a link, not a regular file,
 * over 1 MiB, misnamed, not a valid message) can still be an answer, and core
 * reads it: so that the open filter agrees with core, such a file is opened
 * once (a link followed, a regular file up to ANSWER_PROBE_MAX) only to learn
 * which question it answers. Nothing else is taken from it.
 */
async function probeAnswer(
  fs: MessageFs,
  path: string,
): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const info = await fs.stat(path);
    if (!info.isFile() || info.size > ANSWER_PROBE_MAX) return null;
    handle = await fs.open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > ANSWER_PROBE_MAX) return null;
    return answerOf(JSON.parse(await handle.readFile("utf8")));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

interface ReadResult {
  message: Message | null;
  /** The question a file the dashboard does not read as a message answers. */
  answered: string | null;
}
const nothing: ReadResult = { message: null, answered: null };

async function readOne(
  fs: MessageFs,
  directory: string,
  name: string,
  max: number,
): Promise<ReadResult> {
  const path = join(directory, name);
  const stem = name.slice(0, -".json".length);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let raw: string;
  let bytes: number;
  try {
    handle = await fs.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    bytes = info.size;
    if (
      !readableMessageFile({ name, id: stem, bytes, isRegular: info.isFile() })
    ) {
      await handle.close().catch(() => undefined);
      handle = undefined;
      return { message: null, answered: await probeAnswer(fs, path) };
    }
    raw = await handle.readFile("utf8");
  } catch (error) {
    if (!gone(error)) throw error;
    // A link (O_NOFOLLOW) is unreadable here but core follows it.
    return code(error) === "ENOENT"
      ? nothing
      : { message: null, answered: await probeAnswer(fs, path) };
  } finally {
    await handle?.close().catch(() => undefined);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return nothing; // not JSON: skipped by design
  }
  const message = projectMessage(parsed, max);
  if (
    message &&
    readableMessageFile({ name, id: message.id, bytes, isRegular: true })
  )
    return { message, answered: null };
  // Not a message the dashboard shows (no usable id or time, or filed under
  // another name): core still counts it, so an answer still answers.
  return { message: null, answered: answerOf(parsed) };
}

/**
 * Ids that answers the dashboard does not list as messages reply to (links,
 * oversized or misnamed files), per list the reader returned: core counts
 * them, so the open filter must too.
 */
const answeredElsewhere = new WeakMap<readonly Message[], Set<string>>();
export const answersNotListed = (
  list: readonly Message[],
): ReadonlySet<string> => answeredElsewhere.get(list) ?? new Set();

export interface MessageFileInfo {
  bytes: number;
  isRegular: boolean;
}
/**
 * What is on disk for the snapshot's one rule: the message files of `store`
 * by name, from one typed directory listing and one `stat` of each regular
 * file (at most 256 at once). Null when the listing or a stat fails (the
 * snapshot then falls back to a size estimate); a file that vanishes meanwhile
 * is left out.
 */
export async function listMessageFiles(
  store: string,
  fs: Partial<Pick<MessageFs, "stat">> = {},
): Promise<Map<string, MessageFileInfo> | null> {
  const directory = join(store, "messages");
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    return code(error) === "ENOENT" ? new Map() : null;
  }
  const out = new Map<string, MessageFileInfo>();
  const named = entries.filter((e) => isMessageFile(e.name));
  for (const entry of named)
    if (!entry.isFile()) out.set(entry.name, { bytes: 0, isRegular: false });
  const regular = named.filter((e) => e.isFile());
  const statFile = fs.stat ?? stat;
  try {
    for (let i = 0; i < regular.length; i += 256)
      await Promise.all(
        regular.slice(i, i + 256).map(async (entry) => {
          try {
            const info = await statFile(join(directory, entry.name));
            out.set(entry.name, { bytes: info.size, isRegular: info.isFile() });
          } catch (error) {
            if (code(error) !== "ENOENT") throw error;
          }
        }),
      );
  } catch {
    return null;
  }
  return out;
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
  type Cached = {
    signature: string;
    /** When the read began (what `settleMs` is measured from). */
    startedAt: number;
    /** When it ended (what `ttlMs` is measured from, however long it took). */
    loadedAt: number;
    list: Message[];
  };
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
      names = (await fs.readdir(directory)).filter(isMessageFile);
    } catch (error) {
      if (code(error) === "ENOENT") names = [];
      else throw new ReadFailed();
    }
    const list: Message[] = [];
    const elsewhere = new Set<string>();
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
          const { message, answered } = await readOne(
            fs,
            directory,
            name,
            CACHE_TEXT_STEPS[step] as number,
          );
          if (answered) elsewhere.add(answered);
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
    answeredElsewhere.set(list, elsewhere);
    if (!disposed) {
      const mine: Cached = { signature, startedAt, loadedAt: now(), list };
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
        cached.startedAt - mtimeMs >= settleMs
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
        const { message } = await readOne(
          fs,
          directory,
          `${id}.json`,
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
