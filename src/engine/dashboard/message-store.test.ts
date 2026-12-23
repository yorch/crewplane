import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMessageReader,
  type MessageFs,
  ReadFailed,
  StillLoading,
} from "./message-store.ts";

const t0 = Date.parse("2026-01-01T00:00:00Z");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function board(count: number, text = (n: number) => `m${n}`) {
  const store = mkdtempSync(join(tmpdir(), "crewplane-mstore-"));
  dirs.push(store);
  const directory = join(store, "messages");
  mkdirSync(directory);
  let n = 0;
  const ids: string[] = [];
  const add = (body?: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    n += 1;
    writeFileSync(
      join(directory, `${id}.json`),
      JSON.stringify({
        id,
        at: new Date(t0 + n * 1000).toISOString(),
        from: "a",
        to: "all",
        kind: "update",
        task: null,
        replyTo: null,
        text: body ?? text(n),
        ...extra,
      }),
    );
    ids.push(id);
    return id;
  };
  for (let i = 0; i < count; i++) add();
  return { store, directory, add, ids };
}
const errno = (code: string) =>
  Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

/** Counts file system calls and open handles; `fail(n)` may throw on the nth open. */
function instrument(
  fail?: (n: number, path: string) => Error | null,
  gate?: Promise<void>,
) {
  const stats = { opens: 0, readdirs: 0, openNow: 0, maxOpen: 0, failures: 0 };
  const fs: Partial<MessageFs> = {
    readdir: ((...args: Parameters<typeof readdir>) => {
      stats.readdirs += 1;
      return readdir(...args);
    }) as typeof readdir,
    open: (async (...args: Parameters<typeof open>) => {
      const n = ++stats.opens;
      await gate;
      const error = fail?.(n, String(args[0]));
      if (error) {
        stats.failures += 1;
        throw error;
      }
      const handle = await open(...args);
      stats.openNow += 1;
      stats.maxOpen = Math.max(stats.maxOpen, stats.openNow);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        stats.openNow -= 1;
        return close();
      };
      return handle;
    }) as typeof open,
  };
  return { stats, fs };
}

describe("single flight", () => {
  it("a board that keeps changing never has overlapping reads or more than the cap of open files", async () => {
    const { store, add } = board(4000);
    const { stats, fs } = instrument();
    const reader = createMessageReader(store, {
      concurrency: 16,
      budgetMs: 60_000,
      settleMs: 0,
      fs,
    });
    // 40 writes a second (faster than a read of this board takes), a request
    // every 100 ms, for about two seconds.
    let stop = false;
    const churn = (async () => {
      while (!stop) {
        add();
        await sleep(25);
      }
    })();
    const requests: Promise<unknown>[] = [];
    const until = Date.now() + 2000;
    while (Date.now() < until) {
      requests.push(reader.read());
      await sleep(100);
    }
    stop = true;
    await churn;
    const lists = (await Promise.all(requests)) as unknown[][];
    // Every answer is a complete, sorted board (never a partial one).
    for (const list of lists) expect(list.length).toBeGreaterThanOrEqual(4000);
    expect(stats.maxOpen).toBeLessThanOrEqual(16);
    expect(stats.failures).toBe(0);
    // Reads ran one after another: loads are fewer than requests.
    expect(stats.readdirs).toBeLessThan(requests.length);
  }, 60000);

  it("requests that arrive while a read runs and the board changes share ONE follow-up read", async () => {
    const { store, add } = board(40);
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const { stats, fs } = instrument(undefined, gate);
    const reader = createMessageReader(store, {
      settleMs: 0,
      budgetMs: 30_000,
      fs,
    });
    const first = reader.read();
    await sleep(30); // let the first read start and the directory clock tick
    const added = add("new");
    const waiting = Array.from({ length: 12 }, () => reader.read());
    await sleep(30);
    expect(stats.readdirs).toBe(1); // nothing else started: one read at a time
    release();
    const [early, ...later] = await Promise.all([first, ...waiting]);
    expect(early).toHaveLength(40);
    for (const list of later) expect(list).toBe(later[0]);
    expect(later[0]?.map((m) => m.id)).toContain(added);
    expect(stats.readdirs).toBe(2); // the first read and exactly one follow-up
    expect(stats.opens).toBe(40 + 41);
  });

  it("an unchanged directory is read once and then served from memory", async () => {
    const { store } = board(300);
    const { stats, fs } = instrument();
    const reader = createMessageReader(store, {
      settleMs: 0,
      ttlMs: 60_000,
      fs,
    });
    await sleep(20);
    const lists = [];
    for (let i = 0; i < 6; i++) lists.push(await reader.read());
    expect(stats.readdirs).toBe(1);
    expect(stats.opens).toBe(300);
    for (const list of lists) expect(list).toBe(lists[0]);
    expect(stats.openNow).toBe(0);
  });

  it("waiting is bounded: a slow read answers still-loading and goes on for the next request", async () => {
    const { store } = board(5);
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const { fs } = instrument(undefined, gate);
    const reader = createMessageReader(store, {
      budgetMs: 30,
      settleMs: 0,
      fs,
    });
    await expect(reader.read()).rejects.toBeInstanceOf(StillLoading);
    release();
    await sleep(50);
    await sleep(20);
    expect((await reader.read()).length).toBe(5);
  });
});

/**
 * A file system with no files on disk: `count` message names, a directory
 * signature that moves with every `write()`, and handles that are counted the
 * moment they open until they close, with a turn of the event loop per call so
 * reads genuinely overlap.
 */
function fakeBoard(count: number) {
  const names = Array.from(
    { length: count },
    (_, n) =>
      `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000.json`,
  );
  const stats = { openNow: 0, maxOpen: 0, opens: 0, readdirs: 0, singleMax: 0 };
  let version = 1;
  const tick = () => new Promise<void>((done) => setImmediate(done));
  const body = (name: string) =>
    JSON.stringify({
      id: name.slice(0, -5),
      at: new Date(
        t0 + Number.parseInt(name.slice(0, 8), 16) * 1000,
      ).toISOString(),
      from: "a",
      to: "all",
      kind: "update",
      task: null,
      replyTo: null,
      text: "x",
    });
  const fs: Partial<MessageFs> = {
    stat: (async () => {
      // A real stat is I/O: the gap between "a read ended" and "the next one
      // starts" spans whole turns of the event loop.
      await tick();
      return {
        ino: 1n,
        size: BigInt(version),
        mtimeNs: BigInt(version) * 1_000_000n,
        ctimeNs: BigInt(version) * 1_000_000n,
      };
    }) as unknown as typeof import("node:fs/promises").stat,
    readdir: (async () => {
      stats.readdirs += 1;
      await tick();
      return names.slice();
    }) as unknown as typeof readdir,
    open: (async (path: string) => {
      stats.opens += 1;
      stats.openNow += 1;
      stats.maxOpen = Math.max(stats.maxOpen, stats.openNow);
      await tick();
      const name = String(path).split("/").pop() as string;
      return {
        stat: async () => ({ isFile: () => true, size: 200 }),
        readFile: async () => {
          await tick();
          return body(name);
        },
        close: async () => {
          stats.openNow -= 1;
        },
      };
    }) as unknown as typeof open,
  };
  return {
    fs,
    stats,
    write: () => {
      version += 1;
    },
  };
}

describe("open file handles", () => {
  it("never exceed the cap under bursts: a 5,000 message board, 100 writes a second, a request every millisecond", async () => {
    const { fs, stats, write } = fakeBoard(5000);
    const reader = createMessageReader("/nowhere", {
      concurrency: 64,
      budgetMs: 60_000,
      settleMs: 0,
      fs,
    });
    let stop = false;
    const churn = (async () => {
      while (!stop) {
        write();
        await sleep(10);
      }
    })();
    const requests: Promise<unknown>[] = [];
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      requests.push(reader.read());
      await sleep(1);
    }
    stop = true;
    await churn;
    const lists = (await Promise.all(requests)) as unknown[][];
    for (const list of lists) expect(list).toHaveLength(5000);
    // The claim in the docs: a full read never has more than `concurrency`
    // files open, and reads never overlap (the cap holds across all of them).
    expect(stats.maxOpen).toBeLessThanOrEqual(64);
    expect(stats.openNow).toBe(0);
    expect(stats.readdirs).toBeGreaterThan(1);
    console.info(
      `[measure] ${requests.length} requests, ${stats.readdirs} reads, max open ${stats.maxOpen} of 64`,
    );
  }, 60000);

  it("a request arriving the instant a read ends joins the follow-up instead of starting a second read", async () => {
    const { fs, stats, write } = fakeBoard(300);
    const reader = createMessageReader("/nowhere", {
      concurrency: 32,
      budgetMs: 60_000,
      settleMs: 0,
      fs,
    });
    const first = reader.read();
    // Queue a follow-up behind the running read, then ask again on every
    // microtask while the first one finishes.
    await sleep(1);
    write();
    const queued = reader.read();
    const probes: Promise<unknown>[] = [];
    for (let i = 0; i < 400; i++) {
      probes.push(reader.read());
      await new Promise<void>((done) => queueMicrotask(done));
      await new Promise<void>((done) => setImmediate(done));
    }
    await Promise.all([first, queued, ...probes]);
    expect(stats.maxOpen).toBeLessThanOrEqual(32);
    expect(stats.readdirs).toBeLessThanOrEqual(2);
  }, 30000);

  it("readMessage never has more than 8 reads at once, even as arrivals race the hand-off", async () => {
    const { fs, stats } = fakeBoard(1);
    const reader = createMessageReader("/nowhere", { fs });
    const id = "00000000-0000-4000-8000-000000000000";
    const results: Promise<unknown>[] = [];
    for (let i = 0; i < 400; i++) {
      results.push(reader.readMessage(id));
      if (i % 3 === 0) await new Promise<void>((done) => setImmediate(done));
    }
    await Promise.all(results);
    expect(stats.maxOpen).toBeLessThanOrEqual(8);
    expect(stats.opens).toBe(400);
  }, 30000);
});

describe("read errors", () => {
  it("fail the whole read, are never cached and never return a partial board", async () => {
    const { store } = board(300);
    // Like `ulimit -n`: every 7th open fails with EMFILE.
    let failing = true;
    const { stats, fs } = instrument((n) =>
      failing && n % 7 === 0 ? errno("EMFILE") : null,
    );
    const reader = createMessageReader(store, {
      settleMs: 0,
      concurrency: 8,
      fs,
    });
    await sleep(20);
    await expect(reader.read()).rejects.toBeInstanceOf(ReadFailed);
    expect(reader.holding()).toBe(false);
    expect(stats.openNow).toBe(0); // everything opened was closed
    // The workers stopped instead of finishing a doomed board.
    expect(stats.opens).toBeLessThan(300);
    const opensAfterFailure = stats.opens;
    failing = false;
    const list = await reader.read();
    expect(list).toHaveLength(300);
    // Not cached: the retry read the files again.
    expect(stats.opens - opensAfterFailure).toBe(300);
    expect(reader.holding()).toBe(true);
  });

  it.each(["EMFILE", "ENFILE", "EIO", "EACCES"])(
    "%s on one file fails the read",
    async (code) => {
      const { store } = board(20);
      const { fs } = instrument((n) => (n === 5 ? errno(code) : null));
      const reader = createMessageReader(store, { fs });
      const failure = await reader.read().catch((error) => error);
      expect(failure).toBeInstanceOf(ReadFailed);
      // The message never carries the cause or a path.
      expect(failure.message).toBe("Message history could not be read");
    },
  );

  it("skips a file only when it vanished, is a link, is not a file or is not a message", async () => {
    const { store, directory, add, ids } = board(10);
    const outside = join(store, "outside.json");
    writeFileSync(
      outside,
      JSON.stringify({
        id: randomUUID(),
        at: "2030-01-01T00:00:00Z",
        text: "LEAK",
      }),
    );
    symlinkSync(outside, join(directory, `${randomUUID()}.json`));
    writeFileSync(join(directory, `${randomUUID()}.json`), "{not json");
    writeFileSync(
      join(directory, `${randomUUID()}.json`),
      JSON.stringify({ id: "x", at: "" }),
    );
    mkdirSync(join(directory, `${randomUUID()}.json`));
    writeFileSync(
      join(directory, `${randomUUID()}.json`),
      `{"text":"${"x".repeat(1024 * 1024)}"}`,
    );
    add();
    // Three message files are gone by the time they are opened.
    const vanished = ids.slice(0, 3);
    const { fs } = instrument((_n, path) =>
      vanished.some((id) => path.includes(id)) ? errno("ENOENT") : null,
    );
    const reader = createMessageReader(store, { fs });
    const list = await reader.read();
    expect(list).toHaveLength(11 - 3);
    expect(JSON.stringify(list)).not.toContain("LEAK");
  });

  it("an absent messages directory is an empty board", async () => {
    const store = mkdtempSync(join(tmpdir(), "crewplane-mstore-"));
    dirs.push(store);
    expect(await createMessageReader(store).read()).toEqual([]);
  });
});

describe("memory", () => {
  it("releases the list after the TTL by a timer, and on dispose", async () => {
    const { store } = board(30);
    const reader = createMessageReader(store, { ttlMs: 60, settleMs: 0 });
    await sleep(20);
    await reader.read();
    expect(reader.holding()).toBe(true);
    await sleep(200);
    expect(reader.holding()).toBe(false);
    await reader.read();
    expect(reader.holding()).toBe(true);
    reader.dispose();
    expect(reader.holding()).toBe(false);
  });

  it("keeps the cached list under its byte budget by shortening text, which stays readable whole", async () => {
    const { store, add } = board(0);
    const ids = Array.from({ length: 400 }, () => add("w".repeat(32768)));
    const reader = createMessageReader(store, {
      cacheBudgetBytes: 4 * 1024 * 1024,
    });
    const list = await reader.read();
    expect(list).toHaveLength(400);
    const bytes = list.reduce((sum, m) => sum + m.text.length * 2 + 500, 0);
    expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(list.every((m) => m.textTruncated === true)).toBe(true);
    const whole = await reader.readMessage(ids[7] as string);
    expect(whole?.text).toHaveLength(32768);
    expect(whole?.textTruncated).toBeUndefined();
    expect(await reader.readMessage(randomUUID())).toBeNull();
  });

  it("holds only what it keeps: 3,000 messages of 32 KiB do not stay in memory whole", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    const { store } = board(0);
    const body = JSON.stringify({
      at: "2026-01-01T00:00:00.000Z",
      from: "a",
      to: "all",
      kind: "update",
      task: null,
      replyTo: null,
      text: "y".repeat(32768),
    }).slice(1, -1);
    for (let i = 0; i < 3000; i++) {
      const id = randomUUID();
      writeFileSync(
        join(store, "messages", `${id}.json`),
        `{"id":"${id}",${body}}`,
      );
    }
    gc();
    const before = process.memoryUsage().heapUsed;
    const reader = createMessageReader(store);
    const list = await reader.read();
    gc();
    await sleep(20);
    gc();
    const grown = process.memoryUsage().heapUsed - before;
    expect(list).toHaveLength(3000);
    // 3,000 whole bodies would hold about 98 MB; the budgeted list a fraction.
    expect(grown).toBeLessThan(40 * 1024 * 1024);
    console.info(
      `[measure] 3,000 x 32 KiB messages: heap +${(grown / 1048576).toFixed(1)} MiB, kept text ${list[0]?.text.length} chars`,
    );
  }, 60000);
});

describe("a load slower than the cache lifetime", () => {
  it("is still served to the next request", async () => {
    const { store } = board(3);
    let clock = Date.now() + 60_000;
    let opens = 0;
    const reader = createMessageReader(store, {
      now: () => clock,
      settleMs: 0,
      ttlMs: 10_000,
      fs: {
        open: (async (...args: Parameters<typeof open>) => {
          opens += 1;
          clock += 15_000;
          return open(...args);
        }) as typeof open,
      },
    });
    const first = await reader.read();
    expect(await reader.read()).toBe(first);
    expect(opens).toBe(3);
    clock += 10_000;
    await reader.read();
    expect(opens).toBe(6);
    reader.dispose();
  });
});
