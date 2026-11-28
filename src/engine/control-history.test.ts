import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ControlLogEntry } from "../contracts.ts";
import {
  createHistoryWriter,
  historyFileBytes,
  historyFileName,
  historyLineBytes,
  historyMinEntries,
  historyRotated,
  readControlHistory,
} from "./control-history.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crewplane-history-"));
  chmodSync(dir, 0o700);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (seq: number, extra: Partial<ControlLogEntry> = {}) =>
  ({
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    seq,
    action: "nudge",
    scope: "lane",
    target: "builder",
    outcome: "applied",
    code: "NOTICE_QUEUED",
    at: "2026-11-08T12:00:00.000Z",
    issuer: "cli",
    ...extra,
  }) as ControlLogEntry;
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => entry(from + i));
const seqs = (read: { entries: Array<Record<string, unknown>> }) =>
  read.entries.map((e) => e.seq);
const file = (name = historyFileName) => join(dir, name);
const lineText = (e: ControlLogEntry) => `${JSON.stringify(e)}\n`;
const quiet = { warn: () => {} };

it("appends exactly the entry fields, privately, in order, and never twice", async () => {
  const writer = createHistoryWriter(dir, quiet);
  const window = range(1, 3);
  await writer.start(window, 3);
  await writer.sync(window);
  const text = readFileSync(file(), "utf8");
  expect(
    text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  ).toEqual(window);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  // Nothing new: no further lines, however often it is called.
  await writer.sync(window);
  await writer.sync([...window, entry(4)]);
  expect(readFileSync(file(), "utf8").split("\n").filter(Boolean).length).toBe(
    4,
  );
  expect(writer.stats()).toBeNull();
});

it("a line longer than the bound is refused and counted, never truncated", async () => {
  const writer = createHistoryWriter(dir, quiet);
  const huge = entry(1, { target: "x".repeat(historyLineBytes) });
  await writer.start([huge], 1);
  expect(writer.stats()).toMatchObject({ failures: 1, lastCode: "LONG" });
  expect(() => readFileSync(file(), "utf8")).not.toThrow();
  expect(readFileSync(file(), "utf8")).toBe("");
});

it("rotates by rename, keeps the newest files and never exceeds the on-disk bound", async () => {
  const bound = 2000;
  const writer = createHistoryWriter(dir, {
    ...quiet,
    fileBytes: bound,
    rotated: 3,
  });
  let window: ControlLogEntry[] = [];
  for (let seq = 1; seq <= 120; seq++) {
    window = [...window, entry(seq)].slice(-5);
    await writer.sync(window);
  }
  const names = readdirSync(dir).sort();
  expect(names).toEqual([
    historyFileName,
    `${historyFileName}.1`,
    `${historyFileName}.2`,
    `${historyFileName}.3`,
  ]);
  let total = 0;
  for (const name of names) {
    const size = statSync(file(name)).size;
    expect(size).toBeLessThanOrEqual(bound);
    expect(statSync(file(name)).mode & 0o777).toBe(0o600);
    total += size;
  }
  expect(total).toBeLessThanOrEqual(4 * bound);
  const read = await readControlHistory(dir, {
    mode: "before",
    seq: 1000,
    want: 200,
  });
  const got = seqs(read) as number[];
  expect(got.at(-1)).toBe(120);
  expect(got).toEqual(
    Array.from({ length: got.length }, (_, i) => 120 - got.length + 1 + i),
  );
  // The oldest is whatever the oldest file starts with.
  expect(read.oldest?.seq).toBe(got[0]);
  expect(got.length).toBeGreaterThan(20);
  expect(got.length).toBeLessThan(120);
});

it("documents a retention floor above 2,000 entries within a 4 MiB bound", () => {
  expect(historyMinEntries).toBe(2000);
  // After a rotation the files hold at least the rotated files' worth of lines.
  expect(
    (historyRotated * historyFileBytes) / historyLineBytes,
  ).toBeGreaterThan(historyMinEntries);
  expect((historyRotated + 1) * historyFileBytes).toBe(4 * 1024 * 1024);
});

it("counts a failing append, keeps going, and appends the missed entries once it works", async () => {
  let failing = true;
  let clock = 1_000_000;
  const open = (await import("node:fs/promises")).open;
  const warnings: string[] = [];
  const writer = createHistoryWriter(dir, {
    warn: (message) => warnings.push(message),
    now: () => clock,
    retryMs: 50,
    io: {
      open: (async (...args: Parameters<typeof open>) => {
        if (failing) throw Object.assign(new Error("full"), { code: "ENOSPC" });
        return open(...args);
      }) as typeof open,
    },
  });
  const window = range(1, 4);
  await writer.start(window, 4);
  expect(writer.stats()).toMatchObject({ failures: 1, lastCode: "ENOSPC" });
  expect(warnings).toHaveLength(1);
  // Within the retry delay nothing is attempted; after it, it fails again.
  await writer.sync(window);
  expect(writer.stats()?.failures).toBe(1);
  clock += 60;
  await writer.sync(window);
  expect(writer.stats()?.failures).toBe(2);
  expect(warnings).toHaveLength(1);
  failing = false;
  clock += 60;
  await writer.sync(window);
  expect(
    readFileSync(file(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l).seq),
  ).toEqual([1, 2, 3, 4]);
});

it("abandons an append that never returns and reports it, without blocking the caller", async () => {
  const open = (await import("node:fs/promises")).open;
  let release: () => void = () => {};
  const stuck = new Promise<never>((_, reject) => {
    release = () => reject(Object.assign(new Error("late"), { code: "EIO" }));
  });
  const writer = createHistoryWriter(dir, {
    ...quiet,
    timeoutMs: 60,
    io: { open: (() => stuck) as unknown as typeof open },
  });
  const started = Date.now();
  await writer.start(range(1, 2), 2);
  expect(Date.now() - started).toBeLessThan(1500);
  expect(writer.stats()).toMatchObject({ failures: 1, lastCode: "TIMEOUT" });
  // While it is still stuck, further syncs return at once and start nothing.
  const again = Date.now();
  await writer.sync(range(1, 3));
  expect(Date.now() - again).toBeLessThan(50);
  release();
  await new Promise((done) => setTimeout(done, 20));
});

it("refuses a symlink, a directory and a world-readable file, and counts each", async () => {
  const victim = join(dir, "..", `victim-${process.pid}.txt`);
  writeFileSync(victim, "untouched\n");
  try {
    symlinkSync(victim, file());
    const a = createHistoryWriter(dir, quiet);
    await a.start(range(1, 2), 2);
    expect(a.stats()?.failures).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("untouched\n");
    expect(
      (await readControlHistory(dir, { mode: "before", seq: 9, want: 5 }))
        .readable,
    ).toBe(false);
    rmSync(file());
    mkdirSync(file());
    const b = createHistoryWriter(dir, quiet);
    await b.start(range(1, 2), 2);
    expect(b.stats()?.failures).toBe(1);
    rmSync(file(), { recursive: true });
    writeFileSync(file(), "", { mode: 0o644 });
    chmodSync(file(), 0o644);
    const c = createHistoryWriter(dir, quiet);
    await c.start(range(1, 2), 2);
    expect(c.stats()).toMatchObject({ failures: 1, lastCode: "UNSAFE" });
    expect(readFileSync(file(), "utf8")).toBe("");
    expect((await readControlHistory(dir, null)).readable).toBe(false);
  } finally {
    rmSync(victim, { force: true });
  }
});

it("starts over when the state was reset (older sequence or other ids) and keeps going when it was not", async () => {
  writeFileSync(file(), range(1, 10).map(lineText).join(""), { mode: 0o600 });
  // Same epoch, the window is behind the file: nothing is rewritten or doubled.
  const same = createHistoryWriter(dir, quiet);
  await same.start(range(6, 10), 10);
  expect(readFileSync(file(), "utf8").split("\n").filter(Boolean)).toHaveLength(
    10,
  );
  // The state restarted at 1: the old lines would collide, so they go.
  const reset = createHistoryWriter(dir, quiet);
  const fresh = range(1, 3).map((e) => ({
    ...e,
    id: e.id.replace("0000", "ffff"),
  }));
  await reset.start(fresh, 3);
  expect(
    readFileSync(file(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l).id),
  ).toEqual(fresh.map((e) => e.id));
  // Same sequence numbers, other ids, even though the sequence is not behind.
  writeFileSync(file(), range(1, 5).map(lineText).join(""), { mode: 0o600 });
  const other = createHistoryWriter(dir, quiet);
  const changed = range(4, 8).map((e) => ({
    ...e,
    id: e.id.replace("0000", "eeee"),
  }));
  await other.start(changed, 8);
  expect(
    readFileSync(file(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l).id),
  ).toEqual(changed.map((e) => e.id));
});

it("reads before and after a sequence, across rotated files, tolerating torn and hostile lines", async () => {
  writeFileSync(
    file(`${historyFileName}.2`),
    range(1, 10).map(lineText).join(""),
    {
      mode: 0o600,
    },
  );
  writeFileSync(
    file(`${historyFileName}.1`),
    `${range(11, 20).map(lineText).join("")}not json\n{"seq":"x"}\n\n[1]\n\u0000\u0000\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    file(),
    `${range(21, 30).map(lineText).join("")}{"id":"torn","seq":31,"ac`,
    {
      mode: 0o600,
    },
  );
  const before = await readControlHistory(dir, {
    mode: "before",
    seq: 25,
    want: 8,
  });
  expect(seqs(before)).toEqual([17, 18, 19, 20, 21, 22, 23, 24]);
  expect(before.oldest?.seq).toBe(1);
  expect(
    seqs(await readControlHistory(dir, { mode: "before", seq: 5, want: 50 })),
  ).toEqual([1, 2, 3, 4]);
  expect(
    seqs(await readControlHistory(dir, { mode: "before", seq: 1, want: 5 })),
  ).toEqual([]);
  const after = await readControlHistory(dir, {
    mode: "after",
    seq: 9,
    want: 6,
  });
  expect(seqs(after)).toEqual([9, 10, 11, 12, 13, 14]);
  // The torn last line is never served.
  const tail = await readControlHistory(dir, {
    mode: "before",
    seq: Number.MAX_SAFE_INTEGER,
    want: 500,
  });
  expect(seqs(tail).at(-1)).toBe(30);
  expect(seqs(tail)).toHaveLength(30);
});

it("answers a 50,000 line history within a fixed read budget, from the tail, the middle and the head", async () => {
  const lines: string[] = [];
  for (let seq = 1; seq <= 50_000; seq++) lines.push(lineText(entry(seq)));
  writeFileSync(file(), lines.join(""), { mode: 0o600 });
  const size = statSync(file()).size;
  expect(size).toBeGreaterThan(9 * 1024 * 1024);
  const timed = async (request: Parameters<typeof readControlHistory>[1]) => {
    const started = performance.now();
    const read = await readControlHistory(dir, request);
    return { read, ms: performance.now() - started };
  };
  const tail = await timed({
    mode: "before",
    seq: Number.MAX_SAFE_INTEGER,
    want: 200,
  });
  expect(seqs(tail.read)).toEqual(
    Array.from({ length: 200 }, (_, i) => 49_801 + i),
  );
  const middle = await timed({ mode: "before", seq: 25_001, want: 200 });
  expect(seqs(middle.read)).toEqual(
    Array.from({ length: 200 }, (_, i) => 24_801 + i),
  );
  const head = await timed({ mode: "after", seq: 0, want: 201 });
  expect(seqs(head.read)).toEqual(Array.from({ length: 201 }, (_, i) => 1 + i));
  const deep = await timed({ mode: "after", seq: 40_000, want: 50 });
  expect(seqs(deep.read)).toEqual(
    Array.from({ length: 50 }, (_, i) => 40_000 + i),
  );
  const headOnly = await timed(null);
  expect(headOnly.read.oldest?.seq).toBe(1);
  expect(headOnly.read.entries).toEqual([]);
  // Generous for a loaded machine; a whole-file read of 12 MiB would be far above.
  for (const { ms } of [tail, middle, head, deep, headOnly])
    expect(ms).toBeLessThan(750);
});

it("reads a hostile oversized file with no newlines at the same bounded cost", async () => {
  writeFileSync(file(), Buffer.alloc(32 * 1024 * 1024, 0x41), { mode: 0o600 });
  const started = performance.now();
  const read = await readControlHistory(dir, {
    mode: "before",
    seq: Number.MAX_SAFE_INTEGER,
    want: 200,
  });
  expect(read.entries).toEqual([]);
  expect(read.oldest).toBeNull();
  expect(performance.now() - started).toBeLessThan(750);
});

it("answers nothing, safely, when the control directory is absent or unsafe", async () => {
  const missing = join(dir, "nowhere");
  expect(
    await readControlHistory(missing, { mode: "before", seq: 9, want: 5 }),
  ).toEqual({ entries: [], oldest: null, readable: true });
  chmodSync(dir, 0o755);
  expect((await readControlHistory(dir, null)).readable).toBe(false);
  chmodSync(dir, 0o700);
});
