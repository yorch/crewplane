import { mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  atSecond,
  type Fixture,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "../../tests/support/message-fixture.ts";
import { snapshot } from "../board.ts";
import type { Config, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { discoverProject } from "../project.ts";
import { evaluateOrchestration } from "./orchestration.ts";
import { serve } from "./supervisor.ts";

// Core policy (scheduler, delivery cursors, wait detection) must decide from
// the WHOLE board, never from the dashboard's bounded window. Boards are real
// message files read through the default `snapshot`, and the expected results
// are written out here from the records, independently of the code under test.
const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map(removeTree));
}, 120000);

const now = Date.parse("2026-01-02T00:00:00Z");
const assignedAt = new Date(now - 1e7).toISOString();
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
let counter = 1;
const record = (over: Partial<Fixture>): Fixture => ({
  id: uuid(counter++),
  at: atSecond(counter),
  from: "coordinator",
  to: "B",
  kind: "answer",
  task: null,
  replyTo: null,
  text: "x",
  ...over,
});
const project = async (records: Fixture[]) => {
  const root = makeProject("crewplane-wholeboard-");
  roots.push(root);
  const dir = join(discoverProject(root).store, "messages");
  mkdirSync(dir, { recursive: true });
  await writeMessageFiles(dir, records);
  return root;
};
const config = (root: string, lanes: string[]): Config =>
  ({
    version: 1,
    root,
    binary: process.execPath,
    allowedTasks: ["P1-01", "P1-02"],
    maxParallel: 4,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date(now).toISOString(),
    lanes: Object.fromEntries(lanes.map((l) => [l, { enabled: true }])),
  }) as Config;
const state = (): State => ({
  version: 1,
  running: true,
  pid: 1,
  checkedAt: new Date(now).toISOString(),
  draining: false,
  held: [],
  commands: [],
  records: {},
  notices: {},
});
const live = (id: string, status: "ready" | "working") => ({
  id,
  state: status === "ready" ? "review" : status,
  live: {
    task: id,
    assignment: {
      owner: "B",
      baseCommit: "a".repeat(40),
      at: assignedAt,
      text: "f",
    },
    claim: null,
    status: {
      state: status,
      commit: status === "ready" ? "b".repeat(40) : null,
      at: new Date(now - 5e6).toISOString(),
      text: "f",
    },
    accepted: null,
  },
});
const withTasks = async (root: string, tasks: unknown[]) => {
  const board = await snapshot(root);
  board.tasks.push(...(tasks as never[]));
  return board;
};

it("still sees a pending correction request behind more than 1,000 newer open questions", async () => {
  counter = 1;
  const request = record({
    kind: "request",
    task: "P1-01",
    reviewCommit: "b".repeat(40),
    assignmentId: assignedAt,
    text: "fix the thing ".repeat(2000),
  });
  const questions = Array.from({ length: 1100 }, () =>
    record({ from: "C", to: "coordinator", kind: "question" }),
  );
  const root = await project([request, ...questions]);
  const board = await withTasks(root, [
    live("P1-01", "ready"),
    live("P1-02", "working"),
  ]);
  expect(board.unanswered).toHaveLength(1101);
  expect(board.messages).toHaveLength(1101);
  // Full text, not the dashboard's cut.
  expect(board.unanswered[0]?.text).toBe(request.text);
  const work = evaluateOrchestration(
    board,
    state(),
    config(root, ["coordinator", "B", "C"]),
    now,
  ).work.find((w) => w.lane === "B");
  // B is told to checkpoint its working task for the pending correction.
  expect(work?.reason).toContain("A required correction is pending");
  expect(work?.events).toContain(`checkpoint:${request.id}`);
});

it("delivers every one of 700 new messages in one cycle exactly once", async () => {
  counter = 1;
  const burst = Array.from({ length: 700 }, (_, k) =>
    record({
      kind: k % 2 ? "handoff" : "answer",
      task: "P1-02",
      at: atSecond(k),
    }),
  );
  const root = await project(burst);
  const board = await withTasks(root, [live("P1-02", "working")]);
  const cfg = config(root, ["coordinator", "B"]);
  const first = evaluateOrchestration(board, state(), cfg, now).work.find(
    (w) => w.lane === "B",
  );
  const events = (first?.events ?? []).filter((e) => e.startsWith("message:"));
  expect(events).toHaveLength(700);
  expect(new Set(events)).toEqual(new Set(burst.map((m) => `message:${m.id}`)));
  // Once seen through the newest, nothing is delivered again.
  const seen = state();
  seen.records[first?.key as string] = {
    key: first?.key as string,
    lane: "B",
    task: "P1-02",
    cwd: root,
    status: "idle",
    reason: "",
    seen: [],
    runs: [],
    noProgress: 0,
    inputTokens: 0,
    outputTokens: 0,
    finishedAt: new Date(now - 20000).toISOString(),
    seenMessagesThrough: atSecond(699),
    seenMessagesAtBoundary: [(burst[699] as Fixture).id],
  } as never;
  const again = evaluateOrchestration(board, seen, cfg, now).work.find(
    (w) => w.lane === "B",
  );
  expect((again?.events ?? []).filter((e) => e.startsWith("message:"))).toEqual(
    [],
  );
});

it("a real serve() cycle records a cursor over all 700 messages that share the newest time", async () => {
  counter = 1;
  const same = atSecond(5000);
  const burst = Array.from({ length: 700 }, () =>
    record({
      from: "B",
      to: "coordinator",
      kind: "handoff",
      at: same,
    }),
  );
  const root = await project(burst);
  const directory = controlDirectory(root);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const binary = join(root, "fake.mjs");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
for await(const chunk of process.stdin){}
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
writeFileSync(out,JSON.stringify({state:'waiting',summary:'Synthetic'}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
`,
    { mode: 0o700 },
  );
  const cfg = { ...config(root, ["coordinator"]), binary };
  await writeFile(join(directory, "config.json"), JSON.stringify(cfg));
  const controller = new AbortController();
  const running = serve(cfg, directory, controller.signal);
  const load = async () =>
    JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as State;
  try {
    const end = Date.now() + 60000;
    let cursor: string[] | undefined;
    while (!cursor && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
      const recorded = await load()
        .then((s) => s.records["coordinator:control"])
        .catch(() => undefined);
      if (recorded?.seenMessagesThrough && recorded.status !== "running")
        cursor = recorded.seenMessagesAtBoundary;
    }
    expect(new Set(cursor)).toEqual(new Set(burst.map((m) => m.id)));
  } finally {
    controller.abort();
    await running;
  }
}, 90000);

const fakeBinary = async (root: string) => {
  const binary = join(root, "fake.mjs");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
for await(const chunk of process.stdin){}
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
writeFileSync(out,JSON.stringify({state:'waiting',summary:'Synthetic'}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
`,
    { mode: 0o700 },
  );
  return binary;
};

it("a real serve() cycle starts the reviewer for a request that sits behind more than 1,000 newer open questions", async () => {
  counter = 1;
  const request = record({
    from: "coordinator",
    to: "reviewer",
    kind: "request",
    task: "P1-01",
    reviewCommit: "b".repeat(40),
    text: "Review exactly this commit",
  });
  const questions = Array.from({ length: 1100 }, () =>
    record({ from: "C", to: "coordinator", kind: "question" }),
  );
  const root = await project([request, ...questions]);
  const directory = controlDirectory(root);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const cfg = {
    ...config(root, ["coordinator", "reviewer"]),
    binary: await fakeBinary(root),
    reviewers: ["reviewer"],
  } as Config;
  await writeFile(join(directory, "config.json"), JSON.stringify(cfg));
  const controller = new AbortController();
  // The real board read (default `snapshot`), plus the ready task the pinned
  // review is for (cards and assignments are not what is under test).
  const running = serve(cfg, directory, controller.signal, {
    readBoard: (r: string) => withTasks(r, [live("P1-01", "ready")]),
  } as never);
  const load = async () =>
    JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as State;
  try {
    const end = Date.now() + 60000;
    let key: string | undefined;
    while (!key && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
      key = await load()
        .then((s) =>
          Object.keys(s.records).find((k) => k.startsWith("reviewer:")),
        )
        .catch(() => undefined);
    }
    expect(key).toBe(`reviewer:${request.id}`);
  } finally {
    controller.abort();
    await running;
  }
}, 90000);

it("the core snapshot is the raw board: nothing is bounded, cut, projected or stripped", async () => {
  counter = 1;
  const long = "word ".repeat(7000); // 35,000 characters
  const odd = record({
    from: "C",
    to: "coordinator",
    kind: "question",
    text: `a\u0007b${long}`,
    extra: "kept by the store",
  });
  const rest = Array.from({ length: 3600 }, () =>
    record({ from: "C", to: "coordinator", kind: "question" }),
  );
  const root = await project([odd, ...rest]);
  const board = await snapshot(root);
  expect(board.messages).toHaveLength(3601);
  expect(board.unanswered).toHaveLength(3601);
  const first = board.messages.find((m) => m.id === odd.id);
  expect(first?.text).toBe(odd.text);
  expect(
    (first as unknown as Record<string, unknown>).textTruncated,
  ).toBeUndefined();
  expect(Object.keys(board)).not.toContain("messageCounts");
  expect(Object.keys(board)).not.toContain("messagesTotal");
});
