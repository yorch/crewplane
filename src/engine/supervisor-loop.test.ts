import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config, RecordState, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { processIdentity, recordOwnedRun } from "../run-ownership.ts";
import { liveSupervisorRegistrations } from "../update.ts";
import { validState } from "./control-policy.ts";
import { snapshot } from "./dashboard.ts";
import { boundedNotes, serve } from "./supervisor.ts";
import { watchdogNote } from "./watchdog/policy.ts";

const key = "coordinator:control";
const roots: string[] = [];
beforeEach(() => vi.stubEnv("CREWPLANE_COORD_DIR", undefined));
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Ends the turn with a valid result; `finish()` is available to every body. */
const complete = (state = "waiting") => `finish(${JSON.stringify(state)});`;
/**
 * A project whose fake harness appends each prompt to `prompts` and then runs
 * `body`, with a supervisor started by `run` and always stopped by `stop`.
 */
async function fixture(body = complete(), overrides: Partial<Config> = {}) {
  const root = await mkdtemp(join(tmpdir(), "crewplane-loop-"));
  roots.push(root);
  await writeFile(join(root, ".gitignore"), "*\n!.gitignore\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".gitignore");
  git("commit", "-qm", "test: loop fixture");
  const binary = join(root, "fake.mjs");
  const prompts = join(root, "prompts.jsonl");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {appendFileSync,writeFileSync} from 'node:fs';
let prompt='';
for await(const chunk of process.stdin)prompt+=chunk;
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
const finish=(state)=>{writeFileSync(out,JSON.stringify({state,summary:'Synthetic'}));process.exit(0);};
appendFileSync(${JSON.stringify(prompts)},JSON.stringify(prompt)+'\\n');
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
${body}
`,
    { mode: 0o700 },
  );
  const directory = controlDirectory(root);
  await mkdir(join(directory, "commands"), { recursive: true, mode: 0o700 });
  const config: Config = {
    version: 1,
    root,
    binary,
    allowedTasks: [],
    maxParallel: 4,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: { coordinator: { enabled: true } },
    ...overrides,
  };
  await writeFile(join(directory, "config.json"), JSON.stringify(config));
  const load = async () =>
    JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as State;
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  return {
    root,
    directory,
    config,
    controller,
    load,
    record: async () => (await load()).records[key] as RecordState,
    prompts: async () =>
      (await readFile(prompts, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string),
    command: async (value: Record<string, unknown>) => {
      const id = randomUUID();
      // Published whole, as the CLI does: a half-written command is dropped.
      const path = join(directory, "commands", `${id}.json`);
      await writeFile(
        `${path}.tmp`,
        JSON.stringify({ v: 2, at: new Date().toISOString(), ...value }),
      );
      await rename(`${path}.tmp`, path);
      return id;
    },
    run: (options: Parameters<typeof serve>[3] = {}) => {
      running = serve(config, directory, controller.signal, options);
      void running.catch(() => {});
      return running;
    },
    stop: async () => {
      controller.abort();
      await running?.catch(() => {});
    },
  };
}
const eventually = (check: () => unknown, timeout = 10000) =>
  vi.waitFor(check, { timeout, interval: 25 });
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

it("delivers a task-tagged coordinator note once instead of relaunching for ever", async () => {
  const f = await fixture();
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).status).toBe("idle"),
    );
    await f.command({
      action: "nudge",
      lane: "coordinator",
      task: "T1",
      text: "Synthetic tagged note",
    });
    await eventually(async () => {
      expect((await f.prompts()).length).toBe(2);
      expect((await f.record()).status).toBe("idle");
    });
    expect((await f.prompts())[1]).toContain("[task:T1] Synthetic tagged note");
    await settle(2500);
    expect((await f.prompts()).length).toBe(2);
    expect((await f.load()).notices.coordinator).toBeUndefined();
  } finally {
    await f.stop();
  }
}, 25000);

it("drops a note whose task was accepted, but keeps one whose task is not assigned yet", async () => {
  const f = await fixture(undefined, {
    lanes: { coordinator: { enabled: true }, B: { enabled: false } },
  });
  const accepted = {
    id: "T1",
    state: "completed",
    live: {
      task: "T1",
      assignment: { owner: "B", baseCommit: "a".repeat(40), at: "", text: "" },
      claim: null,
      status: null,
      accepted: { commit: "b".repeat(40) },
    },
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  f.run({
    readBoard: async (root) => {
      const board = await snapshot(root);
      board.tasks.push(accepted as unknown as (typeof board.tasks)[number]);
      return board;
    },
  });
  try {
    await eventually(async () =>
      expect((await f.record()).status).toBe("idle"),
    );
    for (const task of ["T1", "T2"])
      await f.command({ action: "nudge", lane: "B", task, text: "Synthetic" });
    // Commands of the same millisecond apply in either order, one save each,
    // so the kept note alone does not show that the other was read yet.
    await eventually(async () => {
      const state = await f.load();
      expect(state.controlLog?.map((entry) => entry.outcome)).toEqual([
        "applied",
        "applied",
      ]);
      expect(state.notices.B).toEqual(["[task:T2] Synthetic"]);
    });
    expect(errors.mock.calls.flat().join("\n")).toContain(
      "Dropped 1 operator note(s) for B",
    );
  } finally {
    await f.stop();
  }
}, 25000);

it("delivers every queued note across runs when they exceed one prompt", async () => {
  const f = await fixture();
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).status).toBe("idle"),
    );
    await f.command({ action: "pause", lane: "coordinator" });
    await eventually(async () =>
      expect((await f.load()).held).toContain("coordinator"),
    );
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    for (const [index, text] of [
      "FIRST do not touch prod",
      `SECOND ${"x".repeat(16342)}`,
      "THIRD",
    ].entries())
      await f.command({
        action: "nudge",
        lane: "coordinator",
        text,
        at: at(index),
      });
    await eventually(async () =>
      expect((await f.load()).notices.coordinator?.length).toBe(3),
    );
    await f.command({ action: "resume", lane: "coordinator" });
    await eventually(async () => expect((await f.prompts()).length).toBe(3));
    const [, second, third] = await f.prompts();
    expect(second).toContain("FIRST do not touch prod");
    expect(second).toContain("SECOND xxx");
    expect(second).toContain("1 more operator note(s) follow");
    expect(third).toContain("THIRD");
    expect(third).not.toContain("FIRST");
  } finally {
    await f.stop();
  }
}, 25000);

it("cuts an oversized note with a marker rather than omitting it", () => {
  const { encoded, count } = boundedNotes([`KEEP ${"x".repeat(30000)}`]);
  expect(count).toBe(1);
  const [text] = JSON.parse(encoded) as string[];
  expect(text?.startsWith("KEEP xxx")).toBe(true);
  expect(text?.endsWith("[notice truncated for prompt bound]")).toBe(true);
  expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(16384);
  expect(boundedNotes([])).toEqual({ encoded: "[]", count: 0 });
});

it("keeps a note when the harness could not be started", async () => {
  const f = await fixture();
  await writeFile(f.config.binary, "#!/nonexistent/interpreter\n", {
    mode: 0o700,
  });
  await writeFile(
    join(f.directory, "state.json"),
    JSON.stringify({
      version: 2,
      running: false,
      checkedAt: "",
      pid: 1,
      draining: false,
      held: [],
      commands: [],
      records: {},
      notices: { coordinator: ["IMPORTANT"] },
    }),
  );
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).status).toBe("paused"),
    );
    expect((await f.load()).notices.coordinator).toEqual(["IMPORTANT"]);
  } finally {
    await f.stop();
  }
}, 25000);

const seed = (
  f: Awaited<ReturnType<typeof fixture>>,
  record: Partial<RecordState> | null,
  notes: string[],
) =>
  writeFile(
    join(f.directory, "state.json"),
    JSON.stringify({
      version: 2,
      running: false,
      checkedAt: "",
      pid: 1,
      draining: false,
      held: [],
      commands: [],
      records:
        (record && {
          [key]: {
            key,
            lane: "coordinator",
            task: null,
            cwd: f.root,
            status: "paused",
            reason: "",
            seen: [],
            runs: [],
            noProgress: 0,
            inputTokens: 0,
            outputTokens: 0,
            ...record,
          },
        }) ||
        {},
      notices: notes.length ? { coordinator: notes } : {},
    }),
  );

it("gives a denial to the retry when the run that first got it failed", async () => {
  const f = await fixture(
    `const {readFileSync}=await import('node:fs');
const n=readFileSync(new URL('prompts.jsonl',import.meta.url),'utf8').split('\\n').length-1;
if(n===2)process.exit(1);
finish(n===1?'needs_operator':'waiting');`,
  );
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).pauseKind).toBe("decision"),
    );
    await f.command({
      action: "resolve",
      lane: "coordinator",
      pauseId: (await f.record()).pauseId,
      resolution: "deny",
      text: "DO NOT deploy to prod",
    });
    await eventually(async () =>
      expect((await f.record()).pauseKind).toBe("failure"),
    );
    const failed = await f.load();
    expect(failed.notices.coordinator).toEqual([
      "Denied: DO NOT deploy to prod",
    ]);
    expect(failed.noticeQueuedAt?.coordinator).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
    );
    expect(failed.records[key]?.deliveredNotes).toBeUndefined();
    await f.command({ action: "retry", lane: "coordinator" });
    await eventually(async () => {
      expect((await f.prompts()).length).toBe(3);
      expect((await f.record()).status).toBe("idle");
    });
    expect(
      (await f.prompts()).map((p) => p.includes("DO NOT deploy to prod")),
    ).toEqual([false, true, true]);
    // The completed run has read it: nothing is kept or delivered again.
    const done = await f.load();
    expect(done.notices.coordinator).toBeUndefined();
    expect(done.records[key]?.deliveredNotes).toBeUndefined();
  } finally {
    await f.stop();
  }
}, 25000);

it("keeps the notes of a live run on its record and returns them when it is cancelled", async () => {
  const f = await fixture(hang);
  await seed(f, null, ["IMPORTANT"]);
  f.run();
  try {
    await running(f);
    const live = await f.load();
    expect(live.notices.coordinator).toBeUndefined();
    expect(live.records[key]?.deliveredNotes).toEqual(["IMPORTANT"]);
    await f.command({
      action: "cancel",
      lane: "coordinator",
      run: live.records[key]?.runId,
    });
    await eventually(async () =>
      expect((await f.record()).status).toBe("paused"),
    );
    expect((await f.load()).notices.coordinator).toEqual(["IMPORTANT"]);
  } finally {
    await f.stop();
  }
}, 25000);

it("returns the notes of a run that a crashed supervisor left behind", async () => {
  const f = await fixture();
  await seed(
    f,
    {
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      deliveredNotes: ["FIRST"],
    },
    ["SECOND"],
  );
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).pauseKind).toBe("failure"),
    );
    const state = await f.load();
    expect(state.notices.coordinator).toEqual(["FIRST", "SECOND"]);
    expect(state.noticeQueuedAt?.coordinator).toBe("2026-01-01T00:00:00.000Z");
  } finally {
    await f.stop();
  }
}, 25000);

it("writes a readable state when a harness reports absurd token counts", async () => {
  const f = await fixture(
    `console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:Number.MAX_SAFE_INTEGER,output_tokens:5}}));${complete()}`,
  );
  await seed(f, { status: "idle", inputTokens: 7, outputTokens: 7 }, ["go"]);
  f.run();
  try {
    await eventually(async () => {
      expect((await f.prompts()).length).toBe(1);
      expect((await f.record()).status).toBe("idle");
    });
    const state = await f.load();
    expect(state.records[key]).toMatchObject({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 12,
    });
    expect(validState(state)).toBe(true);
  } finally {
    await f.stop();
  }
}, 25000);

it("refuses a nudge beyond 100 waiting notes, and logs what an answer displaces", async () => {
  const f = await fixture();
  const pauseId = randomUUID();
  await seed(
    f,
    { pauseKind: "decision", pauseId },
    Array.from({ length: 100 }, (_, i) => `note ${i}`),
  );
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const outcome = async (id: string) =>
    (await f.load()).controlLog?.find((entry) => entry.id === id);
  f.run();
  try {
    await eventually(async () => expect((await f.load()).running).toBe(true));
    const nudge = await f.command({
      action: "nudge",
      lane: "coordinator",
      text: "one more",
    });
    await eventually(async () =>
      expect(await outcome(nudge)).toMatchObject({
        outcome: "refused",
        code: "NOTES_FULL",
      }),
    );
    expect((await f.load()).notices.coordinator?.[0]).toBe("note 0");
    // Recovery is never refused for want of room.
    const answer = await f.command({
      action: "resolve",
      lane: "coordinator",
      pauseId,
      resolution: "deny",
      text: "no",
    });
    await eventually(async () =>
      expect(await outcome(answer)).toMatchObject({ outcome: "applied" }),
    );
    expect(errors.mock.calls.flat().join("\n")).toContain(
      "Dropped the 1 oldest waiting operator note(s) for coordinator",
    );
    await eventually(async () =>
      expect((await f.prompts())[0]).toContain("Denied: no"),
    );
  } finally {
    await f.stop();
  }
}, 25000);

it("keeps one waiting watchdog note, which is not counted as waiting steering", async () => {
  const f = await fixture();
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).status).toBe("idle"),
    );
    await f.command({ action: "pause", lane: "coordinator" });
    await eventually(async () =>
      expect((await f.load()).held).toContain("coordinator"),
    );
    const note = { action: "nudge", lane: "coordinator", text: watchdogNote };
    const sent: string[] = [await f.command(note)];
    await eventually(async () =>
      expect((await f.load()).notices.coordinator).toEqual([watchdogNote]),
    );
    expect((await f.load()).noticeQueuedAt?.coordinator).toBeUndefined();
    sent.push(await f.command(note));
    await eventually(async () =>
      expect(
        (await f.load()).controlLog
          ?.filter((entry) => sent.includes(entry.id))
          .map((entry) => entry.outcome),
      ).toEqual(["applied", "noop"]),
    );
    expect((await f.load()).notices.coordinator).toEqual([watchdogNote]);
    // An operator's note still counts as waiting.
    await f.command({ ...note, text: "Synthetic" });
    await eventually(async () =>
      expect((await f.load()).notices.coordinator).toHaveLength(2),
    );
    expect((await f.load()).noticeQueuedAt?.coordinator).toBeTruthy();
  } finally {
    await f.stop();
  }
}, 25000);

it("tells watchdog notes about different problems apart", async () => {
  const f = await fixture();
  f.run();
  try {
    await eventually(async () =>
      expect((await f.record()).status).toBe("idle"),
    );
    await f.command({ action: "pause", lane: "coordinator" });
    await eventually(async () =>
      expect((await f.load()).held).toContain("coordinator"),
    );
    const notes = ["T1", "T2"].map(
      (task) => `${watchdogNote} Task ${task} waits.`,
    );
    const outcomes: string[] = [];
    for (const text of [notes[0], notes[1], notes[0]]) {
      const id = await f.command({
        action: "nudge",
        lane: "coordinator",
        text,
      });
      await eventually(async () => {
        const entry = (await f.load()).controlLog?.find((e) => e.id === id);
        expect(entry).toBeTruthy();
        outcomes.push(String(entry?.outcome));
      });
    }
    expect(outcomes).toEqual(["applied", "applied", "noop"]);
    expect((await f.load()).notices.coordinator).toEqual(notes);
    expect((await f.load()).noticeQueuedAt?.coordinator).toBeUndefined();
  } finally {
    await f.stop();
  }
}, 25000);

it("names a task whose reported status is invalid, and the one longest reported ready", async () => {
  const f = await fixture(undefined, { allowedTasks: ["T1"] });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const at = new Date().toISOString();
  f.run({
    readBoard: async (root) => {
      const board = await snapshot(root);
      const task = (id: string, state: string, reportedAt: string) => ({
        id,
        live: {
          assignment: { id, owner: "B", at, baseCommit: "a".repeat(40) },
          status: { state, at: reportedAt },
        },
      });
      const tasks = [
        task("T1", "finished", at),
        task("T2", "ready", at),
        task("T3", "ready", new Date(Date.parse(at) - 60000).toISOString()),
      ];
      return { ...board, tasks } as unknown as typeof board;
    },
  });
  try {
    await eventually(() =>
      expect(errors.mock.calls.flat().join("\n")).toMatch(
        /not scheduled because .*reported status is invalid.*: T1/,
      ),
    );
    await eventually(async () =>
      expect((await f.load()).attention).toMatchObject({
        oldestReadyAt: Date.parse(at) - 60000,
        oldestReadyTask: "T3",
      }),
    );
  } finally {
    await f.stop();
  }
}, 25000);

it.each([
  ["watchdog", watchdogNote],
  ["operator", "Synthetic"],
])(
  "one look prompted by a %s note does not pause the coordinator for lack of progress",
  async (_who, text) => {
    const f = await fixture();
    f.run();
    try {
      await eventually(async () =>
        expect(await f.record()).toMatchObject({
          status: "idle",
          noProgress: 1,
        }),
      );
      await f.command({ action: "nudge", lane: "coordinator", text });
      await eventually(async () => {
        const record = await f.record();
        expect(record.runs).toHaveLength(2);
        expect(record.status).not.toBe("running");
        expect(record.pauseKind).toBeUndefined();
        expect(record.noProgress).toBe(1);
      });
    } finally {
      await f.stop();
    }
  },
  25000,
);

const hang = "setInterval(()=>{},1000);";
const running = (f: Awaited<ReturnType<typeof fixture>>) =>
  eventually(async () => {
    expect((await f.prompts()).length).toBe(1);
    expect((await f.record()).pid).toBeGreaterThan(0);
  });

it("starts nothing when a stop signal arrives during the board read", async () => {
  const f = await fixture();
  let reads = 0;
  await f.run({
    readBoard: async (root) => {
      if (++reads === 2) f.controller.abort();
      return snapshot(root);
    },
  });
  expect(reads).toBe(2);
  expect(await f.prompts()).toEqual([]);
  expect((await f.load()).records).toEqual({});
}, 25000);

it("honours a stop signal delivered while a lane is being prepared", async () => {
  const f = await fixture(complete(), {
    allowedTasks: ["T1"],
    lanes: { coordinator: { enabled: false }, B: { enabled: true } },
  });
  const base = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: f.root,
    encoding: "utf8",
  }).trim();
  // The checkout hook runs inside `git worktree add`, before anything launches.
  const hook = join(f.root, ".git/hooks/post-checkout");
  await writeFile(hook, `#!/bin/sh\nkill -USR2 ${process.pid}\n`, {
    mode: 0o755,
  });
  const onSignal = () => f.controller.abort();
  process.once("SIGUSR2", onSignal);
  try {
    await f.run({
      readBoard: async (root) => {
        const board = await snapshot(root);
        board.tasks.push({
          id: "T1",
          state: "assigned",
          live: {
            task: "T1",
            assignment: { owner: "B", baseCommit: base, at: "", text: "" },
            claim: null,
            status: null,
            accepted: null,
          },
        } as unknown as (typeof board.tasks)[number]);
        return board;
      },
    });
  } finally {
    process.off("SIGUSR2", onSignal);
  }
  expect(f.controller.signal.aborted).toBe(true);
  expect(await f.prompts()).toEqual([]);
  expect((await f.load()).records).toEqual({});
}, 25000);

it("pauses a cancelled run even when the harness exits cleanly with a valid result", async () => {
  const f = await fixture(
    `process.on('SIGTERM',()=>finish('working'));${hang}`,
  );
  f.run({ cleanupGraceMs: 5000 });
  try {
    await running(f);
    await f.command({
      action: "cancel",
      lane: "coordinator",
      run: (await f.record()).runId,
    });
    await eventually(async () =>
      expect((await f.record()).status).toBe("paused"),
    );
    const record = await f.record();
    expect(record).toMatchObject({
      exitCode: 0,
      pauseKind: "failure",
      reason: "Cancelled by operator; retry when ready",
      cancelledRun: record.runId,
    });
    expect(record.finalState).toBeUndefined();
    expect(record.cancelRequested).toBeUndefined();
    await f.command({ action: "retry", lane: "coordinator" });
    await eventually(async () => {
      const next = await f.record();
      expect(next.runId).not.toBe(record.runId);
      expect(next).not.toHaveProperty("cancelledRun");
    });
    // The second run hangs as well; end it with the supervisor.
    await f.command({ action: "stop", cancelActive: true });
  } finally {
    await f.stop();
  }
}, 25000);

/** Supervises a hanging run, then faults on one failed periodic state write. */
async function faulted(error = new Error("Synthetic ENOSPC")) {
  const f = await fixture(`process.on('SIGTERM',()=>{});${hang}`);
  const { publishJson } = await import("../io.ts");
  let fail = false;
  const serving = f.run({
    cleanupGraceMs: 200,
    writeState: async (path, value) => {
      if (fail) {
        fail = false;
        throw error;
      }
      await publishJson(path, value);
    },
  });
  await running(f);
  // The write that stores a new session id tolerates a failure, so let it pass.
  await eventually(async () =>
    expect((await f.record()).sessionId).toBe(
      "00000000-0000-4000-8000-000000000001",
    ),
  );
  fail = true;
  await eventually(async () => {
    expect(fail).toBe(false);
    expect((await f.load()).draining).toBe(true);
  });
  return { ...f, serving };
}

it("still cancels a named run after a supervisor fault", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await faulted();
  const foreign = await f.command({ action: "resume", all: true });
  await f.command({
    action: "cancel",
    lane: "coordinator",
    run: (await f.record()).runId,
  });
  const started = Date.now();
  await expect(f.serving).rejects.toThrow("Synthetic ENOSPC");
  expect(Date.now() - started).toBeLessThan(8000);
  const state = await f.load();
  expect(state.running).toBe(false);
  expect(state.controlLog?.map((entry) => entry.code)).toEqual([
    "CANCEL_REQUESTED",
  ]);
  expect(state.commands).not.toContain(`${foreign}.json`);
  expect(state.records[key]).toMatchObject({
    status: "paused",
    reason: "Cancelled by operator; retry when ready",
  });
  expect(state.records[key]?.pid).toBeUndefined();
}, 25000);

it("says at the time of a fault what failed and which agents are alive", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await faulted(
    Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
    }),
  );
  // The run is still live: nothing has drained yet.
  const { pid } = await f.record();
  const notice = errors.mock.calls.flat().find((l) => /fault/.test(String(l)));
  expect(notice).toContain("ENOSPC: no space left on device, write");
  expect(notice).toContain("the disk is full");
  expect(notice).toContain(f.directory);
  expect(notice).toContain(`coordinator (PID ${pid})`);
  await f.command({ action: "cancel", all: true });
  await expect(f.serving).rejects.toThrow("ENOSPC");
}, 25000);

it("says why the final state was not saved and that a plain start goes on", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await fixture();
  const { publishJson } = await import("../io.ts");
  let readOnly = false;
  const serving = f.run({
    writeState: async (path, value) => {
      if (readOnly)
        throw Object.assign(new Error("EROFS: read-only file system, open"), {
          code: "EROFS",
        });
      await publishJson(path, value);
    },
  });
  await eventually(async () => expect((await f.record()).status).toBe("idle"));
  readOnly = true;
  const failure = await serving.then(
    () => "",
    (error) => String(error),
  );
  expect(failure).toContain("the file system is read-only (EROFS)");
  expect(failure).toContain(join(f.directory, "state.json"));
  expect(failure).toContain("run `crewplane start`");
  // The lease stays, so ownership was not given up unrecorded.
  expect(await readdir(f.directory)).toContain("watcher.lock");
}, 25000);

it("records stop intent and ends live runs after a supervisor fault", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await faulted();
  await f.command({ action: "stop", cancelActive: true });
  await expect(f.serving).rejects.toThrow("Synthetic ENOSPC");
  expect((await f.load()).controlLog?.at(-1)?.code).toBe("STOP_CANCEL");
  expect(
    JSON.parse(await readFile(join(f.directory, "desired.json"), "utf8")),
  ).toMatchObject({ desiredRunning: false, reason: "intentional-stop" });
}, 25000);

it.each([
  ["recovers within the retries", 1200],
  ["stays unreadable past them", 4000],
])(
  "keeps a finished run's result when the board %s",
  async (_name, outage) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await fixture(complete("working"));
    // The harness ends at once, so its completion falls inside the outage.
    let until = 0;
    f.run({
      readBoard: async (root) => {
        if (!until && (await f.prompts()).length) until = Date.now() + outage;
        if (Date.now() < until) throw new Error("Synthetic unreadable board");
        return snapshot(root);
      },
    });
    try {
      await eventually(async () =>
        expect((await f.record()).status).toBe("idle"),
      );
      expect(until).toBeGreaterThan(0);
      expect(await f.record()).toMatchObject({
        exitCode: 0,
        finalState: "working",
        summary: "Synthetic",
        noProgress: outage > 2500 ? 0 : 1,
      });
    } finally {
      await f.stop();
    }
  },
  25000,
);

it("records why nothing is scheduled while the board is unreadable, and clears it", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await fixture();
  let broken = false;
  f.run({
    readBoard: async (root) => {
      if (broken)
        throw new Error("Unreadable board record messages/x.json\n\u0007");
      return snapshot(root);
    },
  });
  try {
    await eventually(async () => expect((await f.load()).queue).toBeTruthy());
    broken = true;
    await eventually(async () => {
      const state = await f.load();
      expect(state.queue).toBeUndefined();
      expect(state.schedulingError).toMatchObject({
        code: "BOARD_UNREADABLE",
        detail: "Unreadable board record messages/x.json",
      });
    });
    await settle(2200);
    const logged = errors.mock.calls
      .flat()
      .filter((line) => String(line).includes("messages/x.json"));
    expect(logged).toHaveLength(1);
    broken = false;
    await eventually(async () => {
      const state = await f.load();
      expect(state.queue).toBeTruthy();
      expect(state.schedulingError).toBeNull();
    });
  } finally {
    await f.stop();
  }
}, 25000);

it("reads the board every intervalSeconds, and at once when something changed", async () => {
  const f = await fixture(complete("waiting"), { intervalSeconds: 60 });
  let reads = 0;
  f.run({
    readBoard: async (root) => {
      reads++;
      return snapshot(root);
    },
  });
  /** Waits for a rescan well before the interval, then for the board to rest. */
  const rescanned = async (since: number) => {
    await eventually(() => expect(reads).toBeGreaterThan(since), 3000);
    await settle(1500);
    return reads;
  };
  try {
    // Start: a first pass launches the coordinator; its end triggers another.
    await eventually(async () => {
      expect((await f.record()).status).toBe("idle");
      expect(reads).toBeGreaterThanOrEqual(4);
    });
    let seen = await rescanned(reads - 1);
    const before = await f.load();
    await settle(2300);
    expect(reads).toBe(seen);
    // The heartbeat goes on while the queue rests.
    const after = await f.load();
    expect(Date.parse(after.checkedAt)).toBeGreaterThan(
      Date.parse(before.checkedAt) + 900,
    );
    expect(after.queue?.evaluatedAt).toBe(before.queue?.evaluatedAt);
    // A command is applied within a tick and is scheduled on straight away.
    await f.command({ action: "pause", lane: "coordinator" });
    seen = await rescanned(seen);
    expect((await f.load()).held).toEqual(["coordinator"]);
    // So is a reloaded configuration; an unchanged one is not.
    await writeFile(
      join(f.directory, "config.json"),
      JSON.stringify({ ...f.config, allowedTasks: ["T1"] }),
    );
    seen = await rescanned(seen);
    expect((await f.load()).scheduling?.allowedTasks).toEqual(["T1"]);
    await settle(1200);
    expect(reads).toBe(seen);
    // A stop does not wait for the interval either.
    const stopping = Date.now();
    await f.stop();
    expect(Date.now() - stopping).toBeLessThan(2000);
  } finally {
    await f.stop();
  }
}, 40000);

it("notices a quiet board change after the interval", async () => {
  const f = await fixture(complete("waiting"), {
    intervalSeconds: 3,
    lanes: { coordinator: { enabled: false } },
  });
  const reads: number[] = [];
  f.run({
    readBoard: async (root) => {
      reads.push(performance.now());
      return snapshot(root);
    },
  });
  try {
    await eventually(() => expect(reads.length).toBeGreaterThanOrEqual(4));
    // Skip the start-up read that precedes the first pass.
    for (const gap of reads.slice(2).map((at, i) => at - (reads[i + 1] ?? 0)))
      expect(gap).toBeGreaterThan(2000);
  } finally {
    await f.stop();
  }
}, 25000);

it("records each launched run outside state.json until its outcome is saved", async () => {
  const f = await fixture(`process.on('SIGTERM',()=>process.exit(0));
setTimeout(()=>finish('waiting'),2000);`);
  const owned = join(f.directory, "owned-runs");
  f.run();
  try {
    await eventually(async () => {
      const [name] = await readdir(owned);
      const run = JSON.parse(await readFile(join(owned, name ?? ""), "utf8"));
      const record = await f.record();
      expect(run).toMatchObject({
        runId: record.runId,
        lane: "coordinator",
        pid: record.pid,
        identity: expect.any(String),
      });
    });
    await eventually(async () => {
      expect((await f.record()).status).toBe("idle");
      expect(await readdir(owned)).toEqual([]);
    });
  } finally {
    await f.stop();
  }
}, 25000);

it("starts no second writer when state.json was moved aside while an earlier agent runs", async () => {
  const f = await fixture();
  const agent = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
  });
  try {
    recordOwnedRun(f.directory, {
      version: 1,
      runId: "1794100000001-00000000-0000-4000-8000-000000000001",
      lane: "coordinator",
      task: null,
      pid: agent.pid as number,
      identity: processIdentity(agent.pid as number),
      launchedAt: new Date().toISOString(),
    });
    await expect(f.run()).rejects.toThrow(
      new RegExp(`coordinator \\(PID ${agent.pid}\\).*cancel --all true`),
    );
    expect(await f.prompts()).toEqual([]);
    // A refused start changes nothing and gives the lease back.
    await expect(f.load()).rejects.toThrow("ENOENT");
    expect(await readdir(f.directory)).not.toContain("watcher.lock");
  } finally {
    process.kill(-(agent.pid as number), "SIGKILL");
    await f.stop();
  }
}, 25000);

it("holds every agent when the state of an earlier start is missing", async () => {
  const f = await fixture();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await writeFile(
    join(f.directory, "desired.json"),
    JSON.stringify({ version: 1, desiredRunning: true }),
  );
  f.run();
  try {
    await eventually(async () =>
      expect(await f.load()).toMatchObject({
        running: true,
        instanceHeld: true,
      }),
    );
    expect(errors.mock.calls.flat().join()).toContain("resume --all true");
    await settle(1500);
    expect(await f.prompts()).toEqual([]);
    await f.command({ action: "resume", all: true });
    await eventually(async () => expect(await f.prompts()).toHaveLength(1));
  } finally {
    await f.stop();
  }
}, 25000);

it("counts a turn that waits on nothing current as no progress", async () => {
  const f = await fixture(complete("waiting"), {
    allowedTasks: ["T1"],
    lanes: { coordinator: { enabled: false }, B: { enabled: true } },
  });
  const assignment = {
    id: "current",
    owner: "B",
    baseCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: f.root,
      encoding: "utf8",
    }).trim(),
    at: new Date().toISOString(),
    text: "",
  };
  const task = {
    id: "T1",
    state: "assigned",
    live: { task: "T1", assignment, claim: null, status: null, accepted: null },
  };
  const question = {
    id: "asked-before-release",
    at: new Date().toISOString(),
    from: "B",
    to: "coordinator",
    kind: "question",
    task: "T1",
    assignmentId: "released",
    replyTo: null,
    text: "Synthetic",
  };
  f.run({
    readBoard: async (root) => {
      const board = await snapshot(root);
      board.tasks.push(task as unknown as (typeof board.tasks)[number]);
      board.messages.push(question);
      board.unanswered.push(question);
      return board;
    },
  });
  try {
    await eventually(async () => {
      const [record] = Object.values((await f.load()).records);
      expect(record).toMatchObject({
        lane: "B",
        status: "idle",
        finalState: "waiting",
        waitingForEvent: false,
        noProgress: 1,
      });
    });
  } finally {
    await f.stop();
  }
}, 25000);

/** The lane's last run was idle Codex work; `running` is a crash's leftover. */
async function switchFixture(running: boolean, record: Partial<RecordState>) {
  const f = await fixture();

  vi.stubEnv("CREWPLANE_CACHE_DIR", join(f.root, "cache"));
  const statePath = join(f.directory, "state.json");
  const state: State = {
    version: 2,
    running,
    checkedAt: "2020-01-01T00:00:00.000Z",
    pid: process.pid,
    draining: false,
    held: [],
    commands: [],
    notices: {},
    records: {
      [key]: {
        key,
        lane: "coordinator",
        task: null,
        cwd: f.root,
        harness: "codex",
        sessionEpoch: "old-epoch",
        sessionId: "00000000-0000-4000-8000-000000000001",
        status: "idle",
        reason: "",
        seen: [],
        runs: [],
        noProgress: 0,
        inputTokens: 0,
        outputTokens: 0,
        ...record,
      },
    },
  };
  await writeFile(statePath, JSON.stringify(state));
  const old: Config = {
    ...f.config,
    lanes: { coordinator: { enabled: false, sessionEpoch: "old-epoch" } },
  };
  const switched: Config = {
    ...f.config,
    binaries: { claude: f.config.binary as string },
    lanes: {
      coordinator: {
        enabled: false,
        harness: "claude",
        model: "opus",
        claudePermissionMode: "plan",
        claudeMcp: "strict",
        claudeSettingSources: ["project"],
        sessionEpoch: "new-epoch",
      },
    },
  };
  /** Starts, runs `during` once it is up, stops; returns why it was refused. */
  const start = async (config: Config, during = async () => {}) => {
    await writeFile(join(f.directory, "config.json"), JSON.stringify(config));
    const controller = new AbortController();
    let started = false;
    const serving = serve(config, f.directory, controller.signal, {
      onStarted: () => {
        started = true;
      },
    });
    const refusal = serving.then(
      () => "",
      (error: Error) => error.message,
    );
    try {
      await Promise.race([
        refusal,
        eventually(() => expect(started).toBe(true)),
      ]);
      if (started) await during();
    } finally {
      controller.abort();
    }
    return refusal;
  };
  const raw = () => readFile(statePath, "utf8");
  return { ...f, old, switched, start, raw };
}

it("refuses a harness switch after a crash on every start, and changes nothing", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await switchFixture(true, {});
  const before = await f.raw();
  const refusals = [await f.start(f.switched), await f.start(f.switched)];
  expect(refusals).toEqual([
    expect.stringContaining("drained idle lane"),
    expect.stringContaining("drained idle lane"),
  ]);
  expect(await f.raw()).toBe(before);
  const left = await readdir(f.directory);
  expect(left).not.toContain("watcher.lock");
  expect(left).not.toContain("desired.json");
  expect(await liveSupervisorRegistrations()).toEqual([]);
  expect(errors.mock.calls.flat().join("\n")).not.toContain("supervisor fault");
  // What to put back, where, and how to go on.
  expect(refusals[1]).toContain("coordinator");
  expect(refusals[1]).toContain('harness "codex" and sessionEpoch "old-epoch"');
  expect(refusals[1]).toContain(join(f.directory, "config.json"));
  expect(refusals[1]).toContain("crewplane stop");
}, 25000);

it("accepts the switch once the previous harness was started and stopped", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The crash also interrupted a run: it needs an explicit retry first.
  const f = await switchFixture(true, { status: "running" });
  expect(await f.start(f.switched)).toContain("drained idle lane");
  expect(
    await f.start(f.old, async () => {
      await f.command({ action: "retry", lane: "coordinator" });
      await eventually(async () =>
        expect((await f.record()).status).toBe("idle"),
      );
    }),
  ).toBe("");
  expect((await f.load()).running).toBe(false);
  expect(await f.start(f.switched)).toBe("");
  // The agent is disabled throughout: the way out starts no run.
  expect(await f.prompts()).toEqual([]);
}, 25000);

it("asks only for a fresh sessionEpoch when the lane is drained and idle", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await switchFixture(false, {});
  const { sessionEpoch: _, ...lane } = f.switched.lanes
    .coordinator as NonNullable<Config["lanes"][string]>;
  const refusal = await f.start({
    ...f.switched,
    lanes: { coordinator: lane },
  });
  expect(refusal).toContain("fresh explicit sessionEpoch");
  expect(refusal).toContain("coordinator");
  expect(refusal).not.toContain("crewplane stop");
  expect(await f.start(f.switched)).toBe("");
}, 25000);

it("reports why a launch failed even when its trace cannot be finished", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await fixture();
  const { publishJson } = await import("../io.ts");
  let failed = false;
  const serving = f.run({
    writeState: async (path, value) => {
      const record = (value as State).records[key];
      if (!failed && record?.status === "running" && !record.pid) {
        failed = true;
        await rm(join(f.root, ".crewplane-state", "operational-traces"), {
          recursive: true,
        });
        throw new Error("Synthetic launch ENOSPC");
      }
      await publishJson(path, value);
    },
  });
  await expect(serving).rejects.toThrow("Synthetic launch ENOSPC");
  expect(await f.record()).toMatchObject({
    status: "paused",
    pauseKind: "failure",
    reason: "Native launch preparation failed; inspect storage and retry",
  });
  expect(await f.prompts()).toEqual([]);
}, 25000);
