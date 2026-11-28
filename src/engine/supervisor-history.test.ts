import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { Config, ControlLogEntry, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { historyFileName } from "./control-history.ts";
import { serve } from "./supervisor.ts";

// Control directories and supervisor registrations never touch the real home.
const isolated = {
  state: process.env.CREWPLANE_STATE_DIR,
  cache: process.env.CREWPLANE_CACHE_DIR,
};
const isolation = mkdtempSync(join(tmpdir(), "crewplane-hist-iso-"));
process.env.CREWPLANE_STATE_DIR = join(isolation, "state");
process.env.CREWPLANE_CACHE_DIR = join(isolation, "cache");
afterAll(() => {
  rmSync(isolation, { recursive: true, force: true });
  if (isolated.state === undefined) delete process.env.CREWPLANE_STATE_DIR;
  else process.env.CREWPLANE_STATE_DIR = isolated.state;
  if (isolated.cache === undefined) delete process.env.CREWPLANE_CACHE_DIR;
  else process.env.CREWPLANE_CACHE_DIR = isolated.cache;
});

/**
 * The control history is a derived copy of `state.controlLog`: these tests run
 * the real `serve()` loop against a synthetic project and a real control
 * directory, never a harness.
 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "crewplane-hist-"));
  await writeFile(join(root, ".gitignore"), ".crewplane-state/\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".");
  git("commit", "-qm", "test: history fixture");
  const directory = controlDirectory(root);
  await mkdir(join(directory, "commands"), { recursive: true, mode: 0o700 });
  const load = async () => {
    try {
      return JSON.parse(
        await readFile(join(directory, "state.json"), "utf8"),
      ) as State;
    } catch {
      return undefined;
    }
  };
  const config: Config = {
    version: 1,
    root,
    binary: process.execPath,
    allowedTasks: [],
    maxParallel: 2,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: { coordinator: { enabled: false }, builder: { enabled: true } },
  } as unknown as Config;
  const history = (name = historyFileName) => join(directory, name);
  const lines = (name = historyFileName) => {
    try {
      return readFileSync(history(name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ControlLogEntry);
    } catch {
      return [];
    }
  };
  return { root, directory, load, config, history, lines };
}
type F = Awaited<ReturnType<typeof fixture>>;
const until = async (check: () => Promise<boolean> | boolean, ms = 12000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("History fixture timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
let tick = 0;
const send = async (f: F, body: object): Promise<string> => {
  const id = crypto.randomUUID();
  // Strictly increasing and in the future, so the supervisor orders them as sent.
  const at = new Date(Date.now() + 60_000 + tick++ * 1000).toISOString();
  await writeFile(
    join(f.directory, "commands", `${id}.json`),
    JSON.stringify({ v: 2, ...body, at }),
  );
  return id;
};
const recorded = async (f: F, id: string) => {
  await until(async () =>
    ((await f.load())?.controlLog ?? []).some((e) => e.id === id),
  );
  return ((await f.load()) as State).controlLog?.find((e) => e.id === id);
};
const base = (extra: object = {}) => ({
  version: 2,
  running: false,
  checkedAt: new Date().toISOString(),
  pid: process.pid,
  draining: false,
  held: [],
  commands: [],
  notices: {},
  records: {},
  ...extra,
});
const start = async (
  f: F,
  options: Parameters<typeof serve>[3] = {},
  state?: object,
) => {
  if (state)
    await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
  await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config));
  const controller = new AbortController();
  const running = serve(f.config, f.directory, controller.signal, options);
  return {
    stop: async () => {
      controller.abort();
      await running;
    },
  };
};
const cleanup = (f: F) =>
  rm(f.root, { recursive: true, force: true, maxRetries: 5 });
const entryOf = (e: ControlLogEntry) => ({
  id: e.id,
  seq: e.seq,
  action: e.action,
  scope: e.scope,
  target: e.target,
  outcome: e.outcome,
  code: e.code,
  at: e.at,
  issuer: e.issuer,
});
const entry = (seq: number, extra: Partial<ControlLogEntry> = {}) =>
  ({
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    seq,
    action: "nudge",
    scope: "lane",
    target: "builder",
    outcome: "applied",
    code: "NOTICE_QUEUED",
    at: new Date().toISOString(),
    issuer: "cli",
    ...extra,
  }) as ControlLogEntry;

const four = (f: F) => [
  send(f, { action: "nudge", lane: "builder", text: "hi", issuer: "cli" }),
  send(f, { action: "retry", lane: "builder", issuer: "dashboard" }),
  send(f, {
    action: "retry",
    lane: "builder",
    expectRev: 99,
    issuer: "dashboard",
  }),
  send(f, { action: "cancel", all: true, issuer: "cli" }),
];

it("records applied, no-change, stale and refused outcomes in history, after the state and before the command file goes", async () => {
  const f = await fixture();
  const violations: string[] = [];
  const open = (await import("node:fs/promises")).open;
  try {
    const run = await start(f, {
      controlHistory: {
        io: {
          // Every append is checked against the disk at that very moment:
          // the outcome must already be in state.json, and its command file
          // must still be there.
          open: (async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            const write = handle.write.bind(handle);
            // biome-ignore lint/suspicious/noExplicitAny: wrapping an overloaded method.
            (handle as any).write = async (buffer: Buffer) => {
              const written = JSON.parse(buffer.toString("utf8").trim()) as {
                id: string;
                seq: number;
              };
              const onDisk = JSON.parse(
                readFileSync(join(f.directory, "state.json"), "utf8"),
              ) as State;
              if (
                !(onDisk.controlLog ?? []).some(
                  (e) => e.id === written.id && e.seq === written.seq,
                )
              )
                violations.push(`seq ${written.seq} appended before the state`);
              if (!onDisk.commands.includes(`${written.id}.json`))
                violations.push(`seq ${written.seq} not in consumed list`);
              if (
                !existsSync(join(f.directory, "commands", `${written.id}.json`))
              )
                violations.push(`seq ${written.seq} command already unlinked`);
              return write(buffer);
            };
            return handle;
          }) as typeof open,
        },
      },
    });
    const ids = await Promise.all(four(f));
    for (const id of ids) await recorded(f, id);
    await until(() => f.lines().length === 4);
    const state = (await f.load()) as State;
    const byId = new Map((state.controlLog ?? []).map((e) => [e.id, e]));
    expect(ids.map((id) => byId.get(id)?.outcome)).toEqual([
      "applied",
      "noop",
      "stale",
      "refused",
    ]);
    // The history is the same sanitized entries, in order, with no extra fields.
    expect(f.lines()).toEqual((state.controlLog ?? []).map(entryOf));
    expect(f.lines().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(violations).toEqual([]);
    expect(statSync(f.history()).mode & 0o777).toBe(0o600);
    expect(statSync(f.directory).mode & 0o777).toBe(0o700);
    // The command files were consumed only after the append.
    await until(() => readdirSync(join(f.directory, "commands")).length === 0);
    expect(state.controlHistory).toBeUndefined();
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("keeps sequence and order across a supervisor restart without duplicates", async () => {
  const f = await fixture();
  try {
    let run = await start(f);
    const first = await Promise.all([
      send(f, { action: "nudge", lane: "builder", text: "a", issuer: "cli" }),
      send(f, { action: "nudge", lane: "builder", text: "b", issuer: "cli" }),
    ]);
    for (const id of first) await recorded(f, id);
    await until(() => f.lines().length === 2);
    await run.stop();
    run = await start(f);
    const second = await Promise.all([
      send(f, { action: "nudge", lane: "builder", text: "c", issuer: "cli" }),
      send(f, { action: "nudge", lane: "builder", text: "d", issuer: "cli" }),
    ]);
    for (const id of second) await recorded(f, id);
    await until(() => f.lines().length === 4);
    const lines = f.lines();
    expect(lines.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(lines.map((e) => e.id)).toEqual([...first, ...second]);
    expect(new Set(lines.map((e) => e.id)).size).toBe(4);
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("rotates at the size bound, keeps at most the configured files and loses nothing from the in-state window", async () => {
  const f = await fixture();
  try {
    const run = await start(f, {
      controlHistory: { fileBytes: 700, rotated: 2 },
    });
    const ids: string[] = [];
    for (let i = 0; i < 14; i++) {
      const id = await send(f, {
        action: "nudge",
        lane: "builder",
        text: `n${i}`,
        issuer: "cli",
      });
      ids.push(id);
      await recorded(f, id);
    }
    await until(() => f.lines().at(-1)?.seq === 14);
    const names = readdirSync(f.directory).filter((n) =>
      n.startsWith(historyFileName),
    );
    expect(names.sort()).toEqual([
      historyFileName,
      `${historyFileName}.1`,
      `${historyFileName}.2`,
    ]);
    for (const name of names) {
      expect(statSync(f.history(name)).size).toBeLessThanOrEqual(700);
      expect(statSync(f.history(name)).mode & 0o777).toBe(0o600);
    }
    // Oldest file first: ascending and contiguous up to the newest entry.
    const all = [
      ...f.lines(`${historyFileName}.2`),
      ...f.lines(`${historyFileName}.1`),
      ...f.lines(),
    ].map((e) => e.seq);
    expect(all.at(-1)).toBe(14);
    expect(all).toEqual(
      Array.from({ length: all.length }, (_, i) => 14 - all.length + 1 + i),
    );
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all.length).toBeLessThan(14);
    // Rotation touched nothing in the authoritative window.
    const state = (await f.load()) as State;
    expect((state.controlLog ?? []).map((e) => e.id)).toEqual(ids);
    expect(state.controlSeq).toBe(14);
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("an append failure neither stalls the supervisor nor changes an outcome, is counted, and heals from the window", async () => {
  const f = await fixture();
  try {
    let failing = true;
    let offset = 0;
    const attempts: number[] = [];
    const real = (await import("node:fs/promises")).open;
    const run = await start(f, {
      controlHistory: {
        retryMs: 1,
        now: () => Date.now() + offset,
        io: {
          open: (async (...args: Parameters<typeof real>) => {
            attempts.push(Date.now());
            if (failing)
              throw Object.assign(new Error("no space"), { code: "ENOSPC" });
            return real(...args);
          }) as typeof real,
        },
      },
    });
    const ids = await Promise.all(four(f));
    for (const id of ids) await recorded(f, id);
    // The commands were consumed and the outcomes are exactly as without a history.
    await until(() => readdirSync(join(f.directory, "commands")).length === 0);
    const state = (await f.load()) as State;
    expect(
      (state.controlLog ?? []).map((e) => [e.seq, e.outcome, e.code]),
    ).toEqual([
      [1, "applied", "NOTICE_QUEUED"],
      [2, "noop", "NOTHING_TO_RECOVER"],
      [3, "stale", "STALE_REVISION"],
      [4, "refused", "RUN_NOT_ACTIVE"],
    ]);
    expect(f.lines()).toEqual([]);
    // Counted and surfaced in the state, while the supervisor keeps cycling.
    await until(
      async () => (await f.load())?.controlHistory?.failures !== undefined,
    );
    expect((await f.load())?.controlHistory).toMatchObject({
      lastCode: "ENOSPC",
    });
    expect((await f.load())?.controlHistory?.failures).toBeGreaterThanOrEqual(
      1,
    );
    const seen = (await f.load())?.checkedAt as string;
    await until(async () => (await f.load())?.checkedAt !== seen);
    // Recovered: the missed entries are appended first, in order, then the new one.
    failing = false;
    offset += 60_000;
    const later = await send(f, {
      action: "nudge",
      lane: "builder",
      text: "later",
      issuer: "cli",
    });
    await recorded(f, later);
    await until(() => f.lines().length === 5);
    expect(f.lines().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(f.lines().at(-1)?.id).toBe(later);
    expect(attempts.length).toBeGreaterThan(0);
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("a command that cannot be appended is still backfilled by the next supervisor start", async () => {
  const f = await fixture();
  try {
    // Simulates a crash between the state save and the append: the first
    // supervisor never manages to write the history.
    const real = (await import("node:fs/promises")).open;
    let run = await start(f, {
      controlHistory: {
        io: {
          open: (async () => {
            throw Object.assign(new Error("io"), { code: "EIO" });
          }) as typeof real,
        },
      },
    });
    const ids = await Promise.all([
      send(f, { action: "nudge", lane: "builder", text: "a", issuer: "cli" }),
      send(f, { action: "nudge", lane: "builder", text: "b", issuer: "cli" }),
    ]);
    for (const id of ids) await recorded(f, id);
    await run.stop();
    expect(f.lines()).toEqual([]);
    run = await start(f);
    await until(() => f.lines().length === 2);
    expect(f.lines().map((e) => e.id)).toEqual(ids);
    const third = await send(f, {
      action: "nudge",
      lane: "builder",
      text: "c",
      issuer: "cli",
    });
    await recorded(f, third);
    await until(() => f.lines().length === 3);
    expect(f.lines().map((e) => e.seq)).toEqual([1, 2, 3]);
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("refuses a symlinked history file, a directory in its place and a file others can read, without stalling", async () => {
  for (const kind of ["symlink", "directory", "lax"] as const) {
    const f = await fixture();
    const victim = join(f.root, "victim.txt");
    try {
      writeFileSync(victim, "untouched\n");
      if (kind === "symlink") symlinkSync(victim, f.history());
      else if (kind === "directory")
        await mkdir(f.history(), { recursive: true });
      else writeFileSync(f.history(), "", { mode: 0o644 });
      const run = await start(f);
      const id = await send(f, {
        action: "nudge",
        lane: "builder",
        text: "x",
        issuer: "cli",
      });
      const outcome = await recorded(f, id);
      expect(outcome).toMatchObject({ outcome: "applied" });
      await until(
        async () => ((await f.load())?.controlHistory?.failures ?? 0) >= 1,
      );
      expect(readFileSync(victim, "utf8"), kind).toBe("untouched\n");
      if (kind === "lax") expect(readFileSync(f.history(), "utf8")).toBe("");
      expect((await f.load())?.controlHistory?.lastCode, kind).toMatch(
        /^[A-Z0-9_]+$/,
      );
      await until(
        () => readdirSync(join(f.directory, "commands")).length === 0,
      );
      await run.stop();
    } finally {
      await cleanup(f);
    }
  }
});

it("starts a new history when state.json was reset, and mends a torn last line", async () => {
  const f = await fixture();
  try {
    // A previous epoch: 50 lines whose ids and sequence the reset state never had.
    writeFileSync(
      f.history(),
      `${Array.from({ length: 50 }, (_, i) => JSON.stringify(entry(i + 1, { id: `ffffffff-0000-4000-8000-${String(i + 1).padStart(12, "0")}` }))).join("\n")}\n`,
      { mode: 0o600 },
    );
    const window = [entry(1), entry(2), entry(3)];
    const run = await start(f, {}, base({ controlSeq: 3, controlLog: window }));
    await until(() => f.lines().length === 3);
    expect(f.lines().map((e) => e.id)).toEqual(window.map((e) => e.id));
    const id = await send(f, {
      action: "nudge",
      lane: "builder",
      text: "x",
      issuer: "cli",
    });
    await recorded(f, id);
    await until(() => f.lines().length === 4);
    expect(f.lines().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    await run.stop();

    // A crash mid-write left a partial line: the next append starts on a new line.
    const state = (await f.load()) as State;
    writeFileSync(
      f.history(),
      `${(state.controlLog ?? []).map((e) => JSON.stringify(entryOf(e))).join("\n")}\n{"id":"torn","seq":5,"act`,
      { mode: 0o600 },
    );
    const again = await start(f);
    const next = await send(f, {
      action: "nudge",
      lane: "builder",
      text: "y",
      issuer: "cli",
    });
    await recorded(f, next);
    const lenient = () =>
      readFileSync(f.history(), "utf8")
        .split("\n")
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as ControlLogEntry];
          } catch {
            return [];
          }
        });
    await until(() => lenient().some((e) => e.id === next));
    const text = readFileSync(f.history(), "utf8").split("\n");
    expect(text.filter((line) => line.startsWith('{"id":"torn"'))).toEqual([
      '{"id":"torn","seq":5,"act',
    ]);
    expect(lenient().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    await again.stop();
  } finally {
    await cleanup(f);
  }
});

it("heals a failed append on a later cycle even when no new command arrives", async () => {
  const f = await fixture();
  try {
    let failing = true;
    let offset = 0;
    const real = (await import("node:fs/promises")).open;
    const run = await start(f, {
      controlHistory: {
        retryMs: 1,
        now: () => Date.now() + offset,
        io: {
          open: (async (...args: Parameters<typeof real>) => {
            if (failing)
              throw Object.assign(new Error("no space"), { code: "ENOSPC" });
            return real(...args);
          }) as typeof real,
        },
      },
    });
    const ids = await Promise.all(four(f));
    for (const id of ids) await recorded(f, id);
    await until(
      async () => (await f.load())?.controlHistory?.failures !== undefined,
    );
    expect(f.lines()).toEqual([]);
    // No further command is ever sent: only the cycle-start sync can heal.
    failing = false;
    offset += 60_000;
    await until(() => f.lines().length === 4);
    expect(f.lines().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("a command with an oversized instant is refused, and later commands are still recorded", async () => {
  const f = await fixture();
  try {
    const run = await start(f);
    const id = crypto.randomUUID();
    await writeFile(
      join(f.directory, "commands", `${id}.json`),
      JSON.stringify({
        v: 2,
        action: "nudge",
        lane: "builder",
        text: "x",
        at: `2026-01-01T00:00:00.${"1".repeat(1500)}Z`,
      }),
    );
    const outcome = await recorded(f, id);
    expect(outcome?.outcome).not.toBe("applied");
    expect(outcome?.at.length).toBeLessThan(40);
    const next = await send(f, {
      action: "nudge",
      lane: "builder",
      text: "y",
      issuer: "cli",
    });
    await recorded(f, next);
    await until(() => f.lines().length === 2);
    expect(f.lines().map((e) => e.id)).toEqual([id, next]);
    expect((await f.load())?.controlHistory).toBeUndefined();
    await run.stop();
  } finally {
    await cleanup(f);
  }
});

it("waits, bounded, for an abandoned history append before releasing the lease", async () => {
  const f = await fixture();
  try {
    // A slow append that outlives its own timeout is awaited at shutdown.
    let finished = false;
    const real = (await import("node:fs/promises")).open;
    const slow = await start(f, {
      controlHistory: {
        timeoutMs: 50,
        io: {
          open: (async (...args: Parameters<typeof real>) => {
            await new Promise((resolve) => setTimeout(resolve, 800));
            const handle = await real(...args);
            finished = true;
            return handle;
          }) as typeof real,
        },
      },
    });
    const id = await send(f, {
      action: "nudge",
      lane: "builder",
      text: "a",
      issuer: "cli",
    });
    await recorded(f, id);
    await slow.stop();
    expect(finished).toBe(true);
  } finally {
    await cleanup(f);
  }
  // A hung append never blocks shutdown beyond the bound.
  const g = await fixture();
  try {
    const real = (await import("node:fs/promises")).open;
    const hung = await start(g, {
      controlHistory: {
        timeoutMs: 50,
        io: {
          open: (async () => new Promise(() => {})) as unknown as typeof real,
        },
      },
    });
    const id = await send(g, {
      action: "nudge",
      lane: "builder",
      text: "a",
      issuer: "cli",
    });
    await recorded(g, id);
    const started = Date.now();
    await hung.stop();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(2500);
    expect(took).toBeLessThan(9000);
  } finally {
    await cleanup(g);
  }
}, 30000);
