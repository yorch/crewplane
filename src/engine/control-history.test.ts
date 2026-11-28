import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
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
import { controlLogView } from "./dashboard/control-log.ts";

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

it("an over-long entry is skipped and counted, never truncated, and never stalls the entries after it", async () => {
  const writer = createHistoryWriter(dir, quiet);
  const huge = entry(2, { target: "x".repeat(historyLineBytes) });
  await writer.start([entry(1)], 1);
  await writer.sync([entry(1), huge, entry(3)]);
  expect(writer.stats()).toMatchObject({
    failures: 0,
    skipped: 1,
    lastCode: "LONG",
  });
  // Later entries still append; the skipped one is not retried or recounted.
  await writer.sync([entry(1), huge, entry(3), entry(4)]);
  await writer.sync([entry(1), huge, entry(3), entry(4), entry(5)]);
  expect(writer.stats()?.skipped).toBe(1);
  const read = await readControlHistory(dir, {
    mode: "after",
    seq: 0,
    want: 50,
  });
  expect(seqs(read)).toEqual([1, 3, 4, 5]);
  expect(readFileSync(file(), "utf8")).not.toContain("xxxx");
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
  ).toEqual({ entries: [], oldest: null, readable: true, unknown: false });
  chmodSync(dir, 0o755);
  // A failed safety check is unsafe, not unknown.
  expect(await readControlHistory(dir, null)).toMatchObject({
    readable: false,
    unknown: false,
  });
  chmodSync(dir, 0o700);
});

// ---------------------------------------------------------------------------
// Review fixes: restore of an older state, hard links, hostile lines, transient faults.

type Open = typeof import("node:fs/promises").open;
const failWith = (code: string) =>
  (async () => {
    throw Object.assign(new Error(code), { code });
  }) as unknown as Open;
const other = (prefix: string) => {
  const made = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(made, 0o700);
  return made;
};
const everything = (directory: string) =>
  readControlHistory(directory, { mode: "after", seq: 0, want: 5000 });
/** Appends entries 1..count in batches the way a long-running supervisor does. */
async function build(
  directory: string,
  count: number,
  options: Parameters<typeof createHistoryWriter>[1] = {},
) {
  const all = range(1, count);
  const writer = createHistoryWriter(directory, { ...quiet, ...options });
  await writer.start([], 0);
  for (let upto = 100; upto < count + 100; upto += 100)
    await writer.sync(
      all.slice(Math.max(0, Math.min(upto, count) - 200), upto),
    );
  return all;
}

it("a restore of an older state of the same history keeps what the state has and drops only the lines beyond it", async () => {
  const all = await build(dir, 1000);
  expect((await everything(dir)).entries.length).toBe(1000);
  const writer = createHistoryWriter(dir, quiet);
  await writer.start(all.slice(790, 990), 990);
  const read = await everything(dir);
  // 990 of 1,000 survive; only the ten lines beyond controlSeq went.
  expect(read.entries.length).toBe(990);
  expect(seqs(read)[0]).toBe(1);
  expect(seqs(read).at(-1)).toBe(990);
  expect(readFileSync(file(), "utf8").endsWith("\n")).toBe(true);
  expect(writer.stats()).toBeNull();
  // The restored state then continues the sequence with new ids.
  const next = entry(991, { id: "11111111-1111-4111-8111-111111111111" });
  await writer.sync([...all.slice(790, 990), next]);
  const after = await everything(dir);
  expect(seqs(after).at(-1)).toBe(991);
  expect(after.entries.at(-1)?.id).toBe(next.id);
  expect(after.entries.length).toBe(991);
});

it("clears all history only on an id conflict, a fresh state or no overlap to verify", async () => {
  for (const [label, window, controlSeq] of [
    [
      "conflict",
      range(791, 990).map((e) => ({
        ...e,
        id: `ffffffff-ffff-4fff-8fff-${String(e.seq).padStart(12, "0")}`,
      })),
      990,
    ],
    ["fresh", [], 0],
    ["no overlap", [], 990],
  ] as const) {
    const directory = other("crewplane-hist-clear-");
    try {
      await build(directory, 1000);
      const writer = createHistoryWriter(directory, quiet);
      await writer.start(window, controlSeq);
      const read = await everything(directory);
      // Only the in-state window itself is appended again.
      expect(seqs(read), label).toEqual(window.map((e) => e.seq));
      expect(writer.stats(), label).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

it("a restore across rotated files survives a crash between any two steps and finishes on the next start", async () => {
  const small = { fileBytes: 20_000, rotated: 3 };
  const clean = other("crewplane-hist-a-");
  try {
    const all = await build(clean, 1000, small);
    // The newest file is entirely beyond the state (unlinked), the next one
    // partly (rewritten by temp file and rename), the others untouched.
    const window = all.slice(650, 850);
    const writer = createHistoryWriter(clean, { ...quiet, ...small });
    await writer.start(window, 850);
    const expected = seqs(await everything(clean));
    expect(expected.at(-1)).toBe(850);
    expect(expected.length).toBeGreaterThan(150);
    const fs = await import("node:fs/promises");
    // Calls: 1 stale-temp unlink, 2 temp unlink, 3 rename, 4 unlink of the newest file.
    for (const killAt of [2, 3, 4]) {
      const crashed = other("crewplane-hist-b-");
      try {
        await build(crashed, 1000, small);
        let calls = 0;
        const gate = () => {
          calls += 1;
          if (calls === killAt)
            throw Object.assign(new Error("killed"), { code: "EIO" });
        };
        const dying = createHistoryWriter(crashed, {
          ...quiet,
          ...small,
          io: {
            rename: (async (from: string, to: string) => {
              gate();
              return fs.rename(from, to);
            }) as never,
            unlink: (async (path: string) => {
              gate();
              return fs.unlink(path);
            }) as never,
          },
        });
        await dying.start(window, 850);
        expect(dying.stats(), `kill ${killAt}`).toMatchObject({
          lastCode: "EIO",
        });
        // Mid-way: nothing at or below the state is lost, order is intact.
        const mid = seqs(await everything(crashed)) as number[];
        for (const seq of expected)
          expect(mid, `kill ${killAt}`).toContain(seq);
        expect(mid, `kill ${killAt}`).toEqual([...mid].sort((a, b) => a - b));
        // The next start finishes the job and ends where an uninterrupted one did.
        const healed = createHistoryWriter(crashed, { ...quiet, ...small });
        await healed.start(window, 850);
        expect(seqs(await everything(crashed)), `kill ${killAt}`).toEqual(
          expected,
        );
        expect(existsSync(join(crashed, `${historyFileName}.tmp`))).toBe(false);
        expect(healed.stats()).toBeNull();
      } finally {
        rmSync(crashed, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(clean, { recursive: true, force: true });
  }
});

it("a restore never follows or deletes through a symlink, whether planted as the temp file, a rotated file or swapped mid-rewrite", async () => {
  const outside = other("crewplane-hist-outside-");
  const victim = join(outside, "victim.txt");
  const forged = `${JSON.stringify(entry(995))}\n`;
  try {
    writeFileSync(victim, "keep\n", { mode: 0o600 });
    // a) a planted temp name is replaced, its target is never written.
    const all = await build(dir, 1000);
    symlinkSync(victim, join(dir, `${historyFileName}.tmp`));
    const writer = createHistoryWriter(dir, quiet);
    await writer.start(all.slice(790, 990), 990);
    expect(readFileSync(victim, "utf8")).toBe("keep\n");
    expect(seqs(await everything(dir)).at(-1)).toBe(990);
    expect(writer.stats()).toBeNull();
    // b) a rotated file that is a symlink to a user file: refused, untouched.
    const unsafe = other("crewplane-hist-unsafe-");
    try {
      await build(unsafe, 1000);
      writeFileSync(victim, forged, { mode: 0o600 });
      symlinkSync(victim, join(unsafe, `${historyFileName}.1`));
      const refused = createHistoryWriter(unsafe, quiet);
      await refused.start(all.slice(790, 990), 990);
      expect(refused.stats()).toMatchObject({ lastCode: "UNSAFE" });
      expect(readFileSync(victim, "utf8")).toBe(forged);
      expect(
        lstatSync(join(unsafe, `${historyFileName}.1`)).isSymbolicLink(),
      ).toBe(true);
    } finally {
      rmSync(unsafe, { recursive: true, force: true });
    }
    // c) the history file is swapped for a symlink between the read and the
    //    rename: the rename replaces the link itself, never its target.
    const swapped = other("crewplane-hist-swap-");
    try {
      writeFileSync(victim, "keep\n", { mode: 0o600 });
      await build(swapped, 1000);
      const real = (await import("node:fs/promises")).rename;
      const racing = createHistoryWriter(swapped, {
        ...quiet,
        io: {
          rename: (async (from: string, to: string) => {
            rmSync(to);
            symlinkSync(victim, to);
            return real(from, to);
          }) as never,
        },
      });
      await racing.start(all.slice(790, 990), 990);
      expect(readFileSync(victim, "utf8")).toBe("keep\n");
      expect(lstatSync(join(swapped, historyFileName)).isFile()).toBe(true);
      expect(seqs(await everything(swapped)).at(-1)).toBe(990);
    } finally {
      rmSync(swapped, { recursive: true, force: true });
    }
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("never appends into, or reads, a history file that is a hard link to another file", async () => {
  const outside = other("crewplane-hist-link-");
  try {
    const precious = join(outside, "precious");
    writeFileSync(precious, `${JSON.stringify(entry(1))}\n`, { mode: 0o600 });
    const before = readFileSync(precious, "utf8");
    linkSync(precious, file());
    const writer = createHistoryWriter(dir, quiet);
    await writer.start([entry(1), entry(2)], 2);
    expect(writer.stats()).toMatchObject({ failures: 1, lastCode: "UNSAFE" });
    expect(readFileSync(precious, "utf8")).toBe(before);
    // Reading refuses it as unsafe (not a transient fault).
    expect(await everything(dir)).toMatchObject({
      entries: [],
      readable: false,
      unknown: false,
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("drops a line longer than 64 KiB as a whole, never stitching its fragments into a forged entry", async () => {
  const forgedHead = `${JSON.stringify(entry(60))}${" ".repeat(70_000)}`;
  const longValid = `{"id":"${entry(50).id}","seq":50,"pad":"${"y".repeat(70_000)}"}`;
  const longTail = `${"z".repeat(70_000)}${JSON.stringify(entry(70))}`;
  const text = [
    lineText(entry(1)),
    `${longValid}\n`,
    lineText(entry(2)),
    `${forgedHead}\n`,
    lineText(entry(3)),
    `${longTail}\n`,
    lineText(entry(4)),
    `${forgedHead}\n`,
  ].join("");
  writeFileSync(file(), text, { mode: 0o600 });
  for (const request of [
    { mode: "before", seq: Number.MAX_SAFE_INTEGER, want: 50 },
    { mode: "before", seq: 5, want: 3 },
    { mode: "after", seq: 0, want: 50 },
    { mode: "after", seq: 2, want: 50 },
  ] as const) {
    const read = await readControlHistory(dir, request);
    const got = seqs(read) as number[];
    expect(
      got.every((seq) => [1, 2, 3, 4].includes(seq)),
      JSON.stringify(request),
    ).toBe(true);
  }
  expect(
    seqs(await readControlHistory(dir, { mode: "after", seq: 0, want: 50 })),
  ).toEqual([1, 2, 3, 4]);
  expect(
    seqs(
      await readControlHistory(dir, {
        mode: "before",
        seq: Number.MAX_SAFE_INTEGER,
        want: 50,
      }),
    ),
  ).toEqual([1, 2, 3, 4]);
});

it("a transient open fault is unknown, never unsafe; a failed safety check is unsafe, never unknown", async () => {
  writeFileSync(file(), range(1, 5).map(lineText).join(""), { mode: 0o600 });
  for (const code of ["EMFILE", "EIO", "EACCES", "ENFILE"])
    expect(
      await readControlHistory(dir, null, failWith(code)),
      code,
    ).toMatchObject({ readable: false, unknown: true, oldest: null });
  // Only the second file faults: what the first held is still returned.
  const real = (await import("node:fs/promises")).open;
  writeFileSync(file(`${historyFileName}.1`), lineText(entry(0)), {
    mode: 0o600,
  });
  const half = (async (path: string, ...rest: unknown[]) => {
    if (String(path).endsWith(".1"))
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    return (real as (...args: unknown[]) => unknown)(path, ...rest);
  }) as unknown as Open;
  const partial = await readControlHistory(
    dir,
    { mode: "after", seq: 0, want: 10 },
    half,
  );
  expect(partial).toMatchObject({ readable: false, unknown: true });
  expect(seqs(partial)).toEqual([1, 2, 3, 4, 5]);
  // Safety failures.
  rmSync(file(`${historyFileName}.1`));
  chmodSync(file(), 0o644);
  expect(await readControlHistory(dir, null)).toMatchObject({
    readable: false,
    unknown: false,
  });
  chmodSync(file(), 0o600);
  rmSync(file());
  symlinkSync(join(dir, "elsewhere"), file());
  expect(await readControlHistory(dir, null)).toMatchObject({
    readable: false,
    unknown: false,
  });
});

const viewState = (first: number, last: number) =>
  ({
    controlSeq: last,
    controlLog: range(first, last),
  }) as never;
const query = { limit: 50, after: null, before: null };

it("the control log view says older entries are unknown after a transient fault, and unsafe only for a failed check", async () => {
  const state = viewState(801, 1000);
  const unknownRead = await controlLogView(state, query, async () => ({
    entries: [],
    oldest: null,
    readable: false,
    unknown: true,
  }));
  expect(unknownRead.retainedFrom).toBeNull();
  expect(unknownRead.retainedFromId).toBeNull();
  expect(unknownRead.hasOlder).toBe(false);
  expect(unknownRead.history).toMatchObject({ readable: false, unknown: true });
  // A reader that throws is a transient fault too.
  const thrown = await controlLogView(state, query, async () => {
    throw new Error("boom");
  });
  expect(thrown.retainedFrom).toBeNull();
  expect(thrown.history).toMatchObject({ readable: false, unknown: true });
  // A failed safety check: the window is all there is.
  const unsafe = await controlLogView(state, query, async () => ({
    entries: [],
    oldest: null,
    readable: false,
    unknown: false,
  }));
  expect(unsafe.retainedFrom).toBe(801);
  expect(unsafe.history).toMatchObject({ readable: false, unknown: false });
  // Healthy history is unchanged.
  const healthy = await controlLogView(state, query, async () => ({
    entries: [],
    oldest: entry(1) as never,
    readable: true,
    unknown: false,
  }));
  expect(healthy.retainedFrom).toBe(1);
  expect(healthy.history).toMatchObject({ readable: true, unknown: false });
  expect(healthy.history.skipped).toBeNull();
});
