import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { until as poll } from "../../tests/support/wait.ts";
import type { Config, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { publishJson } from "../io.ts";
import { recoverControl } from "../recover.ts";
import {
  createDecisionWriter,
  type DecisionRecord,
  readDecision,
} from "./decision-history.ts";
import type { ServeOptions } from "./supervisor/context.ts";
import { serve } from "./supervisor.ts";

// The supervisor runs for real against a synthetic project; every agent is
// disabled, so no harness starts. Expected records are written out by hand.
const until = (check: () => boolean) => poll(check, 12000, "Decision history");
const base = mkdtempSync(join(tmpdir(), "crewplane-decision-"));
let root = "";
let dir = "";
let stop: () => Promise<void> = async () => {};
const pauseId = "00000000-0000-4000-8000-0000000000d1";
const runId = "1794100000001-00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.stubEnv("CREWPLANE_STATE_DIR", join(base, "state"));
  vi.stubEnv("CREWPLANE_CACHE_DIR", join(base, "cache"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-decision-p-")));
  writeFileSync(join(root, ".gitignore"), "*\n!.gitignore\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".gitignore");
  git("commit", "-qm", "test: decision fixture");
  dir = controlDirectory(root);
  mkdirSync(join(dir, "commands"), { recursive: true, mode: 0o700 });
});
afterEach(async () => {
  await stop();
  stop = async () => {};
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

const paused = (extra: object = {}) => ({
  ...{ key: "b", lane: "builder", task: "T1", cwd: root, harness: "codex" },
  ...{ status: "paused", pauseKind: "decision", pauseId, runId, reason: "" },
  ...{ seen: [], runs: [], noProgress: 0, inputTokens: 0, outputTokens: 0 },
  startedAt: "2026-01-01T00:00:00.000Z",
  summary: "May I drop the table?",
  ...extra,
});
const seed = (records: object[] = [paused()], extra: object = {}) =>
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      ...{ version: 2, running: false, checkedAt: "", pid: process.pid },
      ...{ draining: false, held: [], commands: [], notices: {} },
      records: Object.fromEntries(
        records.map((r) => [(r as { key: string }).key, r]),
      ),
      ...extra,
    }),
  );
const load = () =>
  JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as State;
const run = async (options: ServeOptions = {}) => {
  const lane = { enabled: false };
  const config = {
    ...{ version: 1, root, binary: process.execPath, allowedTasks: [] },
    ...{ maxParallel: 1, intervalSeconds: 1, maxRunMinutes: 1 },
    ...{ maxRunsPerHour: 20, confirmedStoppedAt: "2026-01-01T00:00:00.000Z" },
    binaries: { pi: process.execPath },
    lanes: {
      coordinator: lane,
      builder: lane,
      reviewer: {
        ...{ enabled: false, harness: "pi", piPermissions: "no-tools" },
        sessionEpoch: "pi-1",
      },
    },
  } as Config;
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const controller = new AbortController();
  const running = serve(config, dir, controller.signal, options);
  running.catch(() => {});
  stop = async () => {
    controller.abort();
    await running;
  };
  await until(() => existsSync(join(dir, "state.json")) && load().running);
};
const commandFile = (id: string) => join(dir, "commands", `${id}.json`);
const answer = (extra: object = {}) => ({
  ...{ v: 2, action: "resolve", lane: "builder", task: "T1", pauseId },
  ...{ resolution: "approve", text: "Yes, after a backup", issuer: "cli" },
  at: new Date().toISOString(),
  ...extra,
});
const queue = (command: object, id: string = randomUUID()) => {
  writeFileSync(`${commandFile(id)}.tmp`, JSON.stringify(command));
  execFileSync("mv", [`${commandFile(id)}.tmp`, commandFile(id)]);
  return id;
};
const settled = async (id: string) => {
  await until(
    () =>
      load().commands.includes(`${id}.json`) && !existsSync(commandFile(id)),
  );
  return load().controlLog?.find((e) => e.id === id);
};
const kept = () =>
  existsSync(join(dir, "decisions"))
    ? readdirSync(join(dir, "decisions")).sort()
    : [];
const onDisk = (id: string) =>
  JSON.parse(readFileSync(join(dir, "decisions", `${id}.json`), "utf8"));

it("keeps an approval, privately, only after its outcome and before its command goes", async () => {
  seed();
  const order: string[] = [];
  await run({
    decisionHistory: {
      publish: async (path, value, options) => {
        const { id } = value as DecisionRecord;
        if (load().controlLog?.at(-1)?.id === id) order.push("outcome");
        if (existsSync(commandFile(id))) order.push("command");
        await publishJson(path, value, options);
      },
    },
  });
  const command = answer();
  const id = queue(command);
  expect(await settled(id)).toMatchObject({
    code: "APPROVED",
    lane: "builder",
  });
  expect(onDisk(id)).toEqual({
    version: 1,
    id,
    at: command.at,
    issuer: "cli",
    lane: "builder",
    task: "T1",
    runId,
    pauseId,
    resolution: "approve",
    code: "APPROVED",
    question: { text: "May I drop the table?", cut: false },
    note: { text: "Yes, after a backup", cut: false },
  });
  expect(order).toEqual(["outcome", "command"]);
  expect(statSync(join(dir, "decisions")).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "decisions", `${id}.json`)).mode & 0o777).toBe(
    0o600,
  );
  const history = readFileSync(join(dir, "control-history.jsonl"), "utf8");
  expect(JSON.parse(history)).toMatchObject({ id, lane: "builder" });
  expect(history).not.toContain("backup");
  expect(JSON.stringify(load().controlLog)).not.toContain("backup");
  // A restart keeps it and adds nothing.
  await stop();
  await run();
  expect(kept()).toEqual([`${id}.json`]);
  expect(load().decisionHistory).toBeUndefined();
});

it("keeps a denial and findings that were taken over", async () => {
  const other = "00000000-0000-4000-8000-0000000000d2";
  seed([
    paused({ task: null }),
    paused({
      ...{ key: "r", lane: "reviewer", harness: "pi", pauseId: other },
      sessionEpoch: "pi-1",
      summary: "Two findings",
    }),
  ]);
  await run();
  const denied = queue(
    answer({ task: undefined, resolution: "deny", text: "No" }),
  );
  await settled(denied);
  const taken = queue(
    answer({ lane: "reviewer", pauseId: other, issuer: "dashboard" }),
  );
  await settled(taken);
  expect(onDisk(denied)).toMatchObject({
    ...{ lane: "builder", task: null, resolution: "deny", code: "DENIED" },
    note: { text: "No", cut: false },
  });
  expect(onDisk(denied)).not.toHaveProperty("advisory");
  expect(onDisk(taken)).toMatchObject({
    ...{ lane: "reviewer", code: "FINDINGS_TAKEN_OVER", advisory: true },
    ...{ issuer: "dashboard", question: { text: "Two findings", cut: false } },
  });
});

it("keeps nothing of an answer that was stale or invalid", async () => {
  seed();
  await run();
  const outcomes = [
    answer({ pauseId: "00000000-0000-4000-8000-0000000000ff" }),
    answer({ expectRev: 9 }),
    answer({ at: "2026-01-01T00:00:00.000Z" }),
    // Undecodable, so nothing of it is trusted, its time included.
    answer({ text: " " }),
  ].map((command) => queue(command));
  const codes = [];
  for (const id of outcomes) codes.push((await settled(id))?.outcome);
  expect(codes).toEqual(["invalid", "stale", "stale", "stale"]);
  expect(kept()).toEqual([]);
});

const logged = (id: string, at: string) => ({
  commands: [`${id}.json`],
  controlSeq: 1,
  controlLog: [
    {
      ...{ id, seq: 1, action: "resolve", scope: "task", target: "T1" },
      ...{ outcome: "applied", code: "APPROVED", at, issuer: "cli" },
      lane: "builder",
    },
  ],
});
const answered = { status: "idle", pauseKind: undefined, pauseId: undefined };

it("writes the record a crash prevented, once, from the command file", async () => {
  const command = answer({ at: "2026-02-01T00:00:00.000Z" });
  const id = queue(command);
  seed([paused(answered)], logged(id, command.at));
  await run();
  await settled(id);
  const record = onDisk(id);
  expect(record).toMatchObject({
    ...{ id, at: command.at, code: "APPROVED", runId },
    question: { text: "May I drop the table?", cut: false },
    note: { text: "Yes, after a backup", cut: false },
  });
  expect(load().controlSeq).toBe(1);
  expect(load().notices).toEqual({});
  await stop();
  // The crash came after the record: it is left as it is.
  queue({ ...command, text: "Something else" }, id);
  await run();
  await settled(id);
  expect(onDisk(id)).toEqual(record);
  expect(kept()).toEqual([`${id}.json`]);
});

it("does not invent a question or a decision after a crash", async () => {
  const at = "2026-02-01T00:00:00.000Z";
  // It ran again since, so its summary is no longer the question.
  const rerun = queue(answer({ at }));
  seed(
    [paused({ ...answered, startedAt: "2026-02-02T00:00:00.000Z" })],
    logged(rerun, at),
  );
  await run();
  await settled(rerun);
  expect(onDisk(rerun)).toMatchObject({ question: null, runId: null });
  await stop();
  rmSync(join(dir, "decisions"), { recursive: true });
  // Two pauses of one task: not known which was answered.
  const either = queue(answer({ at }));
  seed(
    [paused(answered), paused({ ...answered, key: "b2" })],
    logged(either, at),
  );
  await run();
  await settled(either);
  expect(onDisk(either)).toMatchObject({ question: null });
  await stop();
  rmSync(join(dir, "decisions"), { recursive: true });
  // Not the command that was logged, and one that was never carried out.
  const swapped = queue(answer({ at: "2026-02-01T00:00:01.000Z" }));
  const early = queue(answer({ at }));
  seed([paused()], logged(swapped, at));
  await run();
  await settled(swapped);
  expect((await settled(early))?.outcome).toBe("stale");
  expect(kept()).toEqual([]);
});

it("applies the decision when its record cannot be written, and says so", async () => {
  seed();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let release = () => {};
  const modes = [
    async () => {
      throw Object.assign(new Error("secret text"), { code: "ENOSPC" });
    },
    () => new Promise<void>((resolve) => (release = resolve)),
  ];
  for (const [index, publish] of modes.entries()) {
    seed();
    await run({ decisionHistory: { publish, timeoutMs: 100 } });
    const id = queue(answer());
    expect(await settled(id)).toMatchObject({ outcome: "applied" });
    // The agent's note is queued exactly once.
    expect(load().notices.builder).toEqual([
      "[task:T1] Approved: Yes, after a backup",
    ]);
    await until(() => load().decisionHistory?.failures === 1);
    expect(load().decisionHistory?.lastCode).toBe(
      index === 0 ? "ENOSPC" : "TIMEOUT",
    );
    const next = queue({ v: 2, action: "pause", lane: "builder" });
    expect(await settled(next)).toMatchObject({ outcome: "applied" });
    release();
    await stop();
    expect(kept()).toEqual([]);
  }
  const printed = errors.mock.calls.flat().join("\n");
  expect(printed).toContain("could not be updated (ENOSPC); 1 failure since");
  expect(printed).not.toMatch(/backup|drop the table|secret text/);
});

const record = (n: number, extra: object = {}) =>
  ({
    ...{ version: 1, at: "2026-01-01T00:00:00.000Z", issuer: "cli" },
    ...{ lane: "a", task: null, runId: null, pauseId: null },
    ...{ resolution: "deny", code: "DENIED", question: null },
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    note: { text: "no", cut: false },
    ...extra,
  }) as DecisionRecord;
const quiet = { warn: () => {} };

it("keeps the newest records only, also when the clock went back", async () => {
  const folder = join(dir, "decisions");
  mkdirSync(folder, { mode: 0o700 });
  // More than the limit, and what a crash left behind.
  for (let n = 1; n <= 503; n++) {
    const path = join(folder, `${record(n).id}.json`);
    writeFileSync(path, JSON.stringify(record(n)), { mode: 0o600 });
    utimesSync(path, 4_000_000_000 + n, 4_000_000_000 + n);
  }
  const left = `${record(1).id}.json.${record(2).id}.tmp`;
  writeFileSync(join(folder, left), "{");
  writeFileSync(join(folder, "mine.txt"), "not ours");
  const writer = createDecisionWriter(dir, quiet);
  await writer.start();
  expect(kept()).toHaveLength(501);
  expect(kept()).toContain("mine.txt");
  expect(kept()).not.toContain(left);
  expect(kept()[0]).toBe(`${record(4).id}.json`);
  await writer.keep(record(900));
  expect(kept()).toHaveLength(501);
  expect(kept()).toContain(`${record(900).id}.json`);
  expect(kept()).not.toContain(`${record(4).id}.json`);
  expect(writer.stats()).toBeNull();
});

it("never writes through a symlinked folder, and reads nothing unsafe", async () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(dir, "decisions"));
  const writer = createDecisionWriter(dir, quiet);
  await writer.start();
  await writer.keep(record(1));
  expect(writer.stats()).toMatchObject({ failures: 2, lastCode: "UNSAFE" });
  expect(readdirSync(outside)).toEqual([]);
  expect((await readDecision(dir, record(1).id)).status).toBe("unreadable");
  rmSync(join(dir, "decisions"));
  expect((await readDecision(dir, record(1).id)).status).toBe("absent");
  await writer.keep(record(1));
  expect(await readDecision(dir, record(1).id)).toEqual({
    status: "recorded",
    record: record(1),
  });
  const path = (n: number) => join(dir, "decisions", `${record(n).id}.json`);
  execFileSync("mkfifo", ["-m", "600", path(2)]);
  symlinkSync(path(1), path(3));
  const files: [number, string, number][] = [
    [4, "x".repeat(200 * 1024), 0o600],
    [5, JSON.stringify(record(5)), 0o644],
    [6, JSON.stringify(record(7)), 0o600],
    [7, JSON.stringify(record(7, { version: 2 })), 0o600],
    [8, "{", 0o600],
    [9, JSON.stringify(record(9, { note: "no" })), 0o600],
  ];
  for (const [n, text, mode] of files) writeFileSync(path(n), text, { mode });
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9])
    expect((await readDecision(dir, record(n).id)).status, `${n}`).toBe(
      "unreadable",
    );
  expect((await readDecision(dir, "../state")).status).toBe("absent");
});

it("cuts and cleans the texts, and the largest record can be read", async () => {
  seed([paused({ summary: '\u202Eevil\u0000\u001b[31m "q"\n\ud800' })]);
  await run();
  // 16 KiB is 16,384 bytes: 5,461 three-byte characters and one byte over.
  const id = queue(answer({ text: "€".repeat(6000) }));
  await settled(id);
  expect(onDisk(id).question).toEqual({
    text: 'evil[31m "q"\n\ufffd',
    cut: false,
  });
  expect(onDisk(id).note).toEqual({ text: "€".repeat(5461), cut: true });
  const worst = { text: '"'.repeat(16384), cut: true };
  const writer = createDecisionWriter(dir, quiet);
  await writer.keep(record(1, { question: worst, note: worst }));
  expect((await readDecision(dir, record(1).id)).status).toBe("recorded");
});

it("is left alone by recover", async () => {
  seed();
  await run();
  const id = queue(answer());
  await settled(id);
  await stop();
  stop = async () => {};
  writeFileSync(join(dir, "state.json"), "{");
  expect(
    await recoverControl({ control: dir, confirmed: true, ignorePids: [] }),
  ).toMatchObject({ status: "recovered" });
  await run();
  expect(kept()).toEqual([`${id}.json`]);
});
