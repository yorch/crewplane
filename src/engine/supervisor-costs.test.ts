import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { publishJson } from "../io.ts";
import { usageView } from "./dashboard/usage-view.ts";
import { serve } from "./supervisor.ts";

/** The cost totals in the real supervisor loop, with synthetic harnesses. */

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];
beforeEach(() => vi.stubEnv("CREWPLANE_COORD_DIR", undefined));
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});
const eventually = <T>(check: () => T) =>
  vi.waitFor(check, { timeout: 15000, interval: 25 });

type Harness = "claude" | "opencode" | "codex";
/** A run's script: the costs it reports, then how it ends. */
interface Turn {
  says?: number[];
  end?: "exit" | "hang" | "fail";
}
async function project(harness: Harness, turns: Turn[], version = "2.1.319") {
  const root = await mkdtemp(join(tmpdir(), "crewplane-costs-"));
  roots.push(root);
  await mkdir(join(root, "tasks"));
  await writeFile(join(root, ".gitignore"), "*\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("commit", "-q", "--allow-empty", "-m", "test: cost fixture");
  const binary = join(root, "fake.mjs");
  await writeFile(join(root, "turns.json"), JSON.stringify(turns));
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
for await(const chunk of process.stdin);
const count=${JSON.stringify(join(root, "count"))};
appendFileSync(count,'x');
const turn=JSON.parse(readFileSync(${JSON.stringify(join(root, "turns.json"))}))[readFileSync(count).length-1]??{};
const args=process.argv.slice(2),after=(name)=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
const say=(value)=>console.log(JSON.stringify(value));
const result={state:'waiting',summary:'Synthetic'};
const harness=${JSON.stringify(harness)};
if(harness==='claude'){
  const session_id=after('--session-id')??after('--resume');
  say({type:'system',subtype:'init',session_id,cwd:process.cwd(),model:'claude-opus-5-5',claude_code_version:${JSON.stringify(version)}});
  for(const total_cost_usd of turn.says??[])
    say({type:'result',subtype:'success',is_error:false,session_id,total_cost_usd,usage:{input_tokens:1,output_tokens:1},structured_output:result});
}else if(harness==='opencode'){
  const sessionID=after('--session')??'ses_fixture00000000000000000000';
  say({type:'step_start',sessionID});
  const steps=turn.says??[];
  steps.forEach((cost,i)=>{
    const last=i===steps.length-1;
    if(last)say({type:'text',sessionID,part:{text:JSON.stringify(result)}});
    say({type:'step_finish',sessionID,part:{reason:last?'stop':'tool-calls',cost,tokens:{input:1,output:1}}});
  });
}else{
  say({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'});
  writeFileSync(after('--output-last-message'),JSON.stringify(result));
  say({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});
}
if(turn.end==='fail')process.exitCode=1;
if(turn.end==='hang')setInterval(()=>{},1000);
`,
    { mode: 0o700 },
  );
  const directory = controlDirectory(root);
  await mkdir(join(directory, "commands"), { recursive: true, mode: 0o700 });
  const config: Config = {
    version: 1,
    root,
    binary,
    binaries: { claude: binary, opencode: binary, pi: binary },
    allowedTasks: [],
    maxParallel: 1,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: {
      coordinator: {
        enabled: true,
        harness,
        ...(harness === "claude"
          ? {
              model: "opus",
              claudePermissionMode: "plan" as const,
              claudeMcp: "strict" as const,
              claudeSettingSources: ["project" as const],
            }
          : harness === "opencode"
            ? { model: "fixture/model" }
            : {}),
      },
    },
  };
  const statePath = join(directory, "state.json");
  const load = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as State;
  const f = {
    root,
    statePath,
    load,
    /** Every state the supervisor published, in order. */
    saved: [] as State[],
    start: async (options: Parameters<typeof serve>[3] = {}) => {
      await writeFile(join(directory, "config.json"), JSON.stringify(config));
      const controller = new AbortController();
      const running = serve(config, directory, controller.signal, {
        writeState: async (path, value) => {
          f.saved.push(structuredClone(value) as State);
          await publishJson(path, value);
        },
        ...options,
      });
      const stop = async () => {
        controller.abort();
        await running.catch(() => {});
      };
      stops.push(stop);
      await eventually(async () => expect((await load()).running).toBe(true));
      return stop;
    },
    command: async (value: object) => {
      const id = crypto.randomUUID();
      await writeFile(
        join(directory, "commands", `${id}.json`),
        JSON.stringify({ v: 2, at: new Date().toISOString(), ...value }),
      );
    },
    retry: async () => {
      const { laneRev, generation } = await load();
      await f.command({
        action: "retry",
        lane: "coordinator",
        expectRev: laneRev?.coordinator ?? 0,
        generation,
        text: "Synthetic",
      });
    },
    nudge: () =>
      f.command({ action: "nudge", lane: "coordinator", text: "Synthetic" }),
    total: async () => usageView(await load(), config, null).costs?.total,
    /** Waits until so many runs have ended and are counted. */
    counted: (runs: number) =>
      eventually(async () => {
        expect((await f.total())?.runs).toBe(runs);
        const [record] = Object.values((await load()).records);
        expect(record?.status).not.toBe("running");
      }),
  };
  return f;
}

it("adds up a resumed Claude session and keeps the totals over a restart", async () => {
  // The session's cost after each run: 0.40, 0.65, then 1.00 after a restart.
  const f = await project("claude", [
    { says: [0.4] },
    { says: [0.5, 0.65] },
    { says: [1] },
  ]);
  const stop = await f.start();
  await f.nudge();
  await f.counted(1);
  await f.nudge();
  await f.counted(2);
  const [record] = Object.values((await f.load()).records);
  // The record shows the run's own cost, not its session's.
  expect(record?.reportedCostUsd).toBe(0.25);
  const since = (await f.load()).costs?.since;
  await stop();
  await f.start();
  await f.nudge();
  await f.counted(3);
  expect(await f.total()).toEqual({
    runs: 3,
    reportedRuns: 3,
    partialRuns: 0,
    costUsd: 1,
  });
  expect((await f.load()).costs?.since).toBe(since);
}, 60000);

it.each([
  ["opencode", [{ says: [0.1, 0.2] }, { says: [0.05] }], 2, 0.35],
  ["codex", [{}, {}], 0, null],
] as const)(
  "counts %s runs",
  async (harness, turns, reportedRuns, costUsd) => {
    const f = await project(harness, turns as unknown as Turn[]);
    await f.start();
    await f.nudge();
    await f.counted(1);
    await f.nudge();
    await f.counted(2);
    expect(await f.total()).toEqual({
      runs: 2,
      reportedRuns,
      partialRuns: 0,
      costUsd,
    });
  },
  60000,
);

it("counts the cost a cancelled and a timed-out run had reported", async () => {
  const f = await project("claude", [
    { says: [0.4], end: "hang" },
    { says: [0.9], end: "hang" },
  ]);
  const stop = await f.start();
  await f.nudge();
  const run = await eventually(async () => {
    const [record] = Object.values((await f.load()).records);
    expect(record?.sessionId).toBeDefined();
    return record?.runId;
  });
  // Its result line follows the session's within the same write.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await f.command({ action: "cancel", lane: "coordinator", run });
  await f.counted(1);
  expect(await f.total()).toMatchObject({ reportedRuns: 1, costUsd: 0.4 });
  await stop();
  await f.start({ runTimeoutMs: 1500 });
  await f.retry();
  await f.counted(2);
  // Whether the cancelled session was saved is unknown: 0.50 is the least.
  expect(await f.total()).toEqual({
    runs: 2,
    reportedRuns: 2,
    partialRuns: 1,
    costUsd: 0.9,
  });
}, 60000);

it("counts a run once from whichever saved state a crash leaves behind", async () => {
  const f = await project("claude", [{ says: [0.4] }]);
  const stop = await f.start();
  await f.nudge();
  await f.counted(1);
  await stop();
  const runs = f.saved.filter((state) =>
    Object.values(state.records).some((r) => r.runId),
  );
  // Launched, running, counted: the crash can come after any of these saves.
  const distinct = [
    ...new Map(
      runs.map((state) => {
        const [r] = Object.values(state.records);
        const key = [r?.status, !!r?.pid, !!r?.costRun, r?.finishedAt].join();
        return [key, state];
      }),
    ).values(),
  ];
  expect(distinct.length).toBeGreaterThanOrEqual(3);
  const seen = new Set<number | null | undefined>();
  for (const state of distinct) {
    const lane = "coordinator";
    // Held, so that the restarted supervisor starts nothing new.
    await publishJson(f.statePath, {
      ...state,
      running: false,
      held: [lane],
      commands: [],
    });
    // Twice: the second start must not count it again.
    for (let start = 0; start < 2; start++) await (await f.start())();
    const total = await f.total();
    expect(total?.runs).toBe(1);
    expect([0.4, null]).toContain(total?.costUsd);
    expect(total?.reportedRuns).toBe(total?.costUsd === null ? 0 : 1);
    seen.add(total?.costUsd);
  }
  // Both sides of the save occurred.
  expect(seen).toEqual(new Set([null, 0.4]));
}, 90000);

it("says at least after a run that reported 5 and exited with an error", async () => {
  const f = await project("claude", [
    { says: [3] },
    { says: [5], end: "fail" },
    { says: [7] },
  ]);
  await f.start();
  await f.nudge();
  await f.counted(1);
  await f.nudge();
  await f.counted(2);
  expect(await f.total()).toMatchObject({ partialRuns: 0, costUsd: 5 });
  await f.retry();
  await f.counted(3);
  // 9.00 if the 5.00 was never saved to the session.
  expect(await f.total()).toEqual({
    runs: 3,
    reportedRuns: 3,
    partialRuns: 1,
    costUsd: 7,
  });
}, 60000);

it("counts what the next run reports after a crash in the session's first run", async () => {
  const f = await project("claude", [{}, { says: [7] }]);
  const stop = await f.start();
  await f.nudge();
  await f.counted(1);
  await stop();
  const crashed = f.saved.find((state) =>
    Object.values(state.records).some(
      (r) => r.status === "running" && r.sessionId,
    ),
  );
  expect(crashed).toBeDefined();
  await publishJson(f.statePath, { ...crashed, running: false });
  await f.start();
  await f.retry();
  await f.counted(2);
  expect(await f.total()).toEqual({
    runs: 2,
    reportedRuns: 1,
    partialRuns: 0,
    costUsd: 7,
  });
}, 60000);

it("starts the totals on a state of an earlier version, without its earlier cost", async () => {
  const f = await project("claude", []);
  await publishJson(f.statePath, {
    version: 2,
    running: false,
    checkedAt: "",
    pid: 1,
    draining: false,
    held: ["coordinator"],
    commands: [],
    notices: {},
    records: {
      old: {
        key: "old",
        lane: "coordinator",
        task: null,
        cwd: f.root,
        harness: "claude",
        runId: "1794100000001-00000000-0000-4000-8000-000000000001",
        sessionId: "00000000-0000-4000-8000-000000000002",
        // It was running when that supervisor ended.
        status: "running",
        reason: "",
        seen: [],
        runs: [],
        noProgress: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    },
  });
  const before = Date.now();
  await f.start();
  const { costs } = await f.load();
  expect(costs?.lanes).toEqual({});
  expect(Date.parse(costs?.since ?? "")).toBeGreaterThanOrEqual(before);
}, 30000);
