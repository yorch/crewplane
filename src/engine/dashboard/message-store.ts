import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../../contracts.ts";
import {
  compareMessages,
  messageIdPattern,
  projectMessage,
} from "./message-window.ts";

/**
 * Reads the board's message files for `GET /api/messages`.
 *
 * The board stores one JSON file per message, so there is no index: any read
 * of older history is a read of every file (the snapshot already pays this on
 * each recompute). To keep paging requests from repeating it, the parsed,
 * sorted list is cached. The change signal is the messages directory itself
 * (nanosecond mtime/ctime, size, inode), which changes whenever a message file
 * is added or removed; a cached list is also dropped after `ttlMs`, and a
 * list read while the directory had changed within `settleMs` is never trusted
 * past that instant (a coarse file system clock could otherwise hide a later
 * write). Messages are write-once, so a file never changes in place.
 */
export interface MessageReaderOptions {
  ttlMs?: number;
  settleMs?: number;
  /** How long one request waits for a (re)load before answering "still loading". */
  budgetMs?: number;
  concurrency?: number;
  now?: () => number;
}
export class StillLoading extends Error {
  constructor() {
    super("Message history is still loading");
  }
}

const maxFileBytes = 1024 * 1024;

async function readOne(path: string): Promise<Message | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxFileBytes) return null;
    return projectMessage(JSON.parse(await handle.readFile("utf8")));
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

export function createMessageReader(
  store: string,
  options: MessageReaderOptions = {},
) {
  const ttlMs = options.ttlMs ?? 10_000;
  const settleMs = options.settleMs ?? 2_000;
  const budgetMs = options.budgetMs ?? 10_000;
  const concurrency = options.concurrency ?? 128;
  const now = options.now ?? Date.now;
  const directory = join(store, "messages");
  let cached: { signature: string; loadedAt: number; list: Message[] } | null =
    null;
  let loading: { signature: string; promise: Promise<Message[]> } | null = null;
  const signatureOf = async () => {
    const info = await stat(directory, { bigint: true });
    return {
      signature: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
      mtimeMs: Number(info.mtimeNs / 1_000_000n),
    };
  };
  async function load(): Promise<Message[]> {
    const names = (await readdir(directory)).filter((name) =>
      /^[a-f0-9-]{36}\.json$/.test(name),
    );
    const list: Message[] = [];
    let next = 0;
    const worker = async () => {
      while (next < names.length) {
        const name = names[next++] as string;
        const message = await readOne(join(directory, name));
        if (message && messageIdPattern.test(message.id)) list.push(message);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, names.length) }, worker),
    );
    return list.sort(compareMessages);
  }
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
      if (!loading || loading.signature !== signature) {
        const startedAt = now();
        const promise = load().then((list) => {
          cached = { signature, loadedAt: startedAt, list };
          return list;
        });
        const entry = { signature, promise };
        loading = entry;
        const clear = () => {
          if (loading === entry) loading = null;
        };
        promise.then(clear, clear);
      }
      const pending = (loading as { promise: Promise<Message[]> }).promise;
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
  };
}
