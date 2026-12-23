import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config, RecordState, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { controlsView, parseControlRequest } from "./dashboard/controls.ts";
import { snapshot } from "./dashboard.ts";
import { serve } from "./supervisor.ts";

/** Operator verbs for a lane that has several records for one task. */

const session = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const runId = (n: number) => `179410000000${n}-${session(n)}`;
const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];
beforeEach(() => vi.stubEnv("CREWPLANE_COORD_DIR", undefined));
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});
const eventually = (check: () => unknown) =>
  vi.waitFor(check, { timeout: 12000, interval: 25 });

async function project(lanes: Config["lanes"]) {
  const root = await mkdtemp(join(tmpdir(), "crewplane-records-"));
  roots.push(root);
  await mkdir(join(root, "tasks"));
  await writeFile(join(root, "tasks/T1.md"), "# T1\nOwner: builder.\n");
  await writeFile(join(root, ".gitignore"), "*\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", "-f", ".");
  git("commit", "-qm", "test: records fixture");
  const directory = controlDirectory(root);
  await mkdir(join(directory, "commands"), { recursive: true, mode: 0o700 });
  const config: Config = {
    version: 1,
    root,
    binary: process.execPath,
    allowedTasks: ["T1"],
    maxParallel: 1,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: { coordinator: { enabled: false }, ...lanes },
  };
  const load = async () =>
    JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as State;
  const command = async (value: object) => {
    const id = randomUUID();
    const path = join(directory, "commands", `${id}.json`);
    await writeFile(
      `${path}.tmp`,
      JSON.stringify({ v: 2, at: new Date().toISOString(), ...value }),
    );
    await rename(`${path}.tmp`, path);
    return id;
  };
  return {
    root,
    directory,
    config,
    git,
    load,
    run: async (options: Parameters<typeof serve>[3] = {}) => {
      await writeFile(join(directory, "config.json"), JSON.stringify(config));
      const controller = new AbortController();
      const running = serve(config, directory, controller.signal, options);
      stops.push(async () => {
        controller.abort();
        await running.catch(() => {});
      });
      await eventually(async () => expect((await load()).running).toBe(true));
    },
    /** Queues a command and returns the outcome the supervisor recorded. */
    outcome: async (value: object) => {
      const id = await command(value);
      return eventually(async () => {
        const entry = (await load()).controlLog?.find((e) => e.id === id);
        expect(entry).toBeDefined();
        return `${entry?.outcome} ${entry?.code}`;
      }) as Promise<string>;
    },
  };
}
/** What the dashboard offers for the lane, as the page reads it. */
const offered = (state: State, config: Config, lane: string) =>
  (
    controlsView(true, state, config, { running: true }) as {
      lanes: Array<{
        lane: string;
        rev: number;
        tasks: Array<{
          runId: string;
          sessionId: string;
          pauseId: string;
          verbs: string[];
        }>;
      }>;
    }
  ).lanes.find((l) => l.lane === lane);

it("resolves the decision of a second review round of the same task", async () => {
  const f = await project({ reviewer: { enabled: true } });
  const prompts = join(f.root, "prompts");
  f.config.binary = join(f.root, "fake.mjs");
  // Every odd run asks the operator; the run after the answer ends normally.
  await writeFile(
    f.config.binary,
    `#!/usr/bin/env node
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
for await(const chunk of process.stdin);
appendFileSync(${JSON.stringify(prompts)},'x');
const n=readFileSync(${JSON.stringify(prompts)}).length;
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-'+String(Math.ceil(n/2)).padStart(12,'0')}));
writeFileSync(out,JSON.stringify({state:n%2?'needs_operator':'waiting',summary:'Synthetic'}));
`,
    { mode: 0o700 },
  );
  const base = f.git("rev-parse", "HEAD").trim();
  const agents = (...args: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL("./agents.ts", import.meta.url)), ...args],
        { cwd: f.root, encoding: "utf8" },
      ),
    ) as { id: string };
  // biome-ignore format: one option per pair reads best.
  agents("assign", "--agent", "coordinator", "--task", "T1", "--owner", "builder", "--ref", base, "--text", "Synthetic");
  const request = () =>
    // biome-ignore format: one option per pair reads best.
    agents("send", "--agent", "coordinator", "--to", "reviewer", "--kind", "request", "--task", "T1", "--commit", base, "--text", "Review it");
  await f.run({
    readBoard: async (root) => {
      const board = await snapshot(root);
      const live = board.tasks.find((t) => t.id === "T1")?.live;
      if (live)
        live.status = {
          state: "ready",
          at: new Date().toISOString(),
          commit: base,
          text: "Synthetic",
        } as NonNullable<typeof live.status>;
      return board;
    },
  });
  for (const round of [1, 2]) {
    const { id } = request();
    await eventually(async () => {
      const records = Object.values((await f.load()).records);
      expect(records).toHaveLength(round);
      expect(records.filter((r) => r.pauseKind === "decision")).toHaveLength(1);
    });
    const state = await f.load();
    const lane = offered(state, f.config, "reviewer");
    const target = lane?.tasks.filter((t) => t.verbs.includes("resolve"));
    expect(target).toHaveLength(1);
    const parsed = parseControlRequest(
      {
        action: "resolve",
        lane: "reviewer",
        task: "T1",
        pauseId: target?.[0]?.pauseId,
        resolution: round === 1 ? "approve" : "deny",
        text: `Answer ${round}`,
        expectRev: lane?.rev,
        requestId: randomUUID(),
      },
      {
        generation: state.generation,
        lanes: ["reviewer"],
        at: new Date().toISOString(),
      },
    );
    if (!parsed.ok) throw new Error(parsed.message);
    expect(await f.outcome(parsed.value)).toBe(
      round === 1 ? "applied APPROVED" : "applied DENIED",
    );
    // The answered run ends, then the reviewer closes its request.
    await eventually(async () => {
      expect(await readFile(prompts, "utf8")).toHaveLength(round * 2);
      for (const r of Object.values((await f.load()).records))
        expect(r.status).toBe("idle");
    });
    // biome-ignore format: one option per pair reads best.
    agents("send", "--agent", "reviewer", "--to", "coordinator", "--kind", "answer", "--reply-to", id, "--text", "Reviewed");
  }
}, 40000);

const record = (n: number, extra: Partial<RecordState>): RecordState => ({
  key: `builder:T1:${n}`,
  lane: "builder",
  task: "T1",
  cwd: "",
  harness: "codex",
  sessionId: session(n),
  runId: runId(n),
  status: "idle",
  reason: "",
  seen: [],
  runs: [],
  noProgress: 0,
  inputTokens: 0,
  outputTokens: 0,
  ...extra,
});
async function seeded(records: RecordState[]) {
  const f = await project({ builder: { enabled: false, harness: "codex" } });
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
      notices: {},
      records: Object.fromEntries(records.map((r) => [r.key, r])),
    }),
  );
  await f.run();
  return f;
}
const newSession = {
  action: "retry",
  lane: "builder",
  task: "T1",
  newSession: true,
  text: "Synthetic",
};
const cleanup = {
  action: "retry",
  lane: "builder",
  task: "T1",
  confirmCleanup: true,
  text: "Synthetic",
};
const failed = { status: "paused", pauseKind: "failure" } as const;

it("resets the session of the record that failed, not of an earlier idle one", async () => {
  const f = await seeded([record(1, {}), record(2, failed)]);
  expect(await f.outcome(newSession)).toBe("applied NEW_SESSION");
  const { records } = await f.load();
  expect(records["builder:T1:1"]?.sessionId).toBe(session(1));
  expect(records["builder:T1:2"]).toMatchObject({ status: "idle" });
  expect(records["builder:T1:2"]?.sessionId).toBeUndefined();
}, 20000);

it("resets the pinned session, and refuses to guess or to use a stale pin", async () => {
  const f = await seeded([record(1, {}), record(2, {}), record(3, {})]);
  expect(await f.outcome(newSession)).toBe("invalid AMBIGUOUS_TARGET");
  expect(await f.outcome({ ...newSession, expectSession: "gone" })).toBe(
    "invalid STALE_REVISION",
  );
  // The dashboard offers each of them with its own session as the pin.
  const pins = offered(await f.load(), f.config, "builder")
    ?.tasks.filter((t) => t.verbs.includes("retry-new-session"))
    .map((t) => t.sessionId);
  expect(pins?.toSorted()).toEqual([session(1), session(2), session(3)]);
  expect(await f.outcome({ ...newSession, expectSession: session(2) })).toBe(
    "applied NEW_SESSION",
  );
  const { records } = await f.load();
  expect(Object.values(records).map((r) => !!r.sessionId)).toEqual([
    true,
    false,
    true,
  ]);
}, 20000);

it("confirms the cleanup of the record that needs it", async () => {
  const f = await seeded([
    record(1, {}),
    record(2, { ...failed, cleanupUnverified: true }),
  ]);
  const pins = offered(await f.load(), f.config, "builder")
    ?.tasks.filter((t) => t.verbs.includes("retry-confirm-cleanup"))
    .map((t) => t.runId);
  expect(pins).toEqual([runId(2)]);
  expect(await f.outcome({ ...cleanup, expectRun: runId(3) })).toBe(
    "invalid STALE_RUN",
  );
  expect(await f.outcome(cleanup)).toBe("applied CLEANUP_ACKNOWLEDGED");
  const { records } = await f.load();
  expect(records["builder:T1:2"]?.cleanupUnverified).toBeUndefined();
  expect(records["builder:T1:2"]?.status).toBe("idle");
}, 20000);

it.runIf(process.platform === "linux")(
  "refuses to confirm a cleanup while a process of that run is alive, and names it",
  async () => {
    // Its own session, as an agent's escaped child has.
    const left = spawn("sleep", ["60"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env.PATH, CREWPLANE_RUN_ID: runId(2) },
    });
    try {
      const f = await seeded([
        record(1, {}),
        record(2, { ...failed, cleanupUnverified: true }),
      ]);
      expect(await f.outcome(cleanup)).toBe("refused PROCESSES_ALIVE");
      const kept = (await f.load()).records["builder:T1:2"];
      expect(kept).toMatchObject({ status: "paused", cleanupUnverified: true });
      expect(kept?.reason).toContain(`PID ${left.pid}`);
      left.kill("SIGKILL");
      await new Promise((resolve) => left.once("exit", resolve));
      expect(await f.outcome(cleanup)).toBe("applied CLEANUP_ACKNOWLEDGED");
    } finally {
      left.kill("SIGKILL");
    }
  },
  20000,
);

it("has nothing to do when every run is to be cancelled and none is live", async () => {
  const f = await seeded([record(1, {})]);
  expect(await f.outcome({ action: "cancel", all: true })).toBe(
    "noop RUN_NOT_ACTIVE",
  );
  expect(
    await f.outcome({ action: "cancel", lane: "builder", run: runId(1) }),
  ).toBe("refused RUN_NOT_ACTIVE");
}, 20000);

it("does not call cancelling everything done over an unproven cleanup", async () => {
  const f = await seeded([record(1, { cleanupUnverified: true })]);
  expect(await f.outcome({ action: "cancel", all: true })).toBe(
    "refused CLEANUP_UNVERIFIED",
  );
}, 20000);

it("confirms one cleanup at a time when two records need it", async () => {
  const f = await seeded([
    record(1, { ...failed, cleanupUnverified: true }),
    record(2, { ...failed, cleanupUnverified: true }),
  ]);
  expect(await f.outcome(cleanup)).toBe("invalid AMBIGUOUS_TARGET");
  expect(await f.outcome({ ...cleanup, expectRun: runId(2) })).toBe(
    "applied CLEANUP_ACKNOWLEDGED",
  );
  const { records } = await f.load();
  expect(records["builder:T1:1"]?.cleanupUnverified).toBe(true);
  expect(records["builder:T1:2"]?.cleanupUnverified).toBeUndefined();
}, 20000);

it.each(["accepted", "moved"])(
  "refuses an answer to a decision whose task was %s, and keeps the pause",
  async (how) => {
    const f = await project({
      builder: { enabled: true },
      other: { enabled: false },
    });
    const prompts = join(f.root, "prompts");
    f.config.binary = join(f.root, "fake.mjs");
    await writeFile(
      f.config.binary,
      `#!/usr/bin/env node
import {appendFileSync,writeFileSync} from 'node:fs';
let input='';for await(const chunk of process.stdin)input+=chunk;
appendFileSync(${JSON.stringify(prompts)},input+'\\n=====\\n');
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'${session(1)}'}));
writeFileSync(out,JSON.stringify({state:'needs_operator',summary:'May I?'}));
`,
      { mode: 0o700 },
    );
    // biome-ignore format: one option per pair reads best.
    execFileSync(process.execPath, [fileURLToPath(new URL("./agents.ts", import.meta.url)), "assign", "--agent", "coordinator", "--task", "T1", "--owner", "builder", "--ref", "HEAD", "--text", "Synthetic"], { cwd: f.root });
    let gone = false;
    await f.run({
      readBoard: async (root) => {
        const board = await snapshot(root);
        const live = board.tasks.find((t) => t.id === "T1")?.live;
        if (live && gone) {
          if (how === "moved") live.assignment.owner = "other";
          else
            live.accepted = {
              commit: "a".repeat(40),
              at: new Date().toISOString(),
              text: "Synthetic",
            } as unknown as NonNullable<typeof live.accepted>;
        }
        return board;
      },
    });
    const paused = async () =>
      Object.values((await f.load()).records).find(
        (r) => r.pauseKind === "decision",
      );
    const { pauseId } = (await eventually(async () => {
      const record = await paused();
      expect(record?.pauseId).toBeDefined();
      return record;
    })) as RecordState;
    const answer = (resolution: string) => ({
      ...{
        action: "resolve",
        lane: "builder",
        task: "T1",
        pauseId,
        resolution,
      },
      text: "Synthetic answer",
    });
    gone = true;
    for (const resolution of ["approve", "deny"])
      expect(await f.outcome(answer(resolution))).toBe(
        "refused DECISION_CLOSED",
      );
    const state = await f.load();
    expect((await paused())?.pauseId).toBe(pauseId);
    expect(state.notices.builder ?? []).toEqual([]);
    // The task came back, so the same question can be answered after all.
    gone = false;
    expect(await f.outcome(answer("approve"))).toBe("applied APPROVED");
    await eventually(async () =>
      expect(await readFile(prompts, "utf8")).toContain("Synthetic answer"),
    );
  },
  40000,
);
