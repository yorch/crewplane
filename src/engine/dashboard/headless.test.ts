import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Config, State } from "../supervisor.ts";
import { projectHeadless, readHeadless } from "./headless.ts";

const now = Date.parse("2026-11-08T01:00:00Z");
const config: Config = {
  version: 1,
  root: "/synthetic",
  binary: "/synthetic/codex",
  allowedTasks: ["P1-06"],
  maxParallel: 4,
  intervalSeconds: 10,
  maxRunMinutes: 25,
  maxRunsPerHour: 20,
  confirmedStoppedAt: "2026-11-08T00:00:00Z",
  lanes: {
    coordinator: { enabled: true },
    B: { enabled: true, model: "configured-test-model" },
  },
};
const state: State = {
  version: 1,
  running: true,
  checkedAt: new Date(now).toISOString(),
  pid: 100,
  draining: false,
  held: ["coordinator"],
  commands: ["private-command"],
  notices: { coordinator: ["private-notice"] },
  records: {
    b: {
      key: "b",
      lane: "B",
      task: "P1-06",
      cwd: "/synthetic/b",
      sessionId: "synthetic-session",
      status: "running",
      reason: "Verification",
      pid: 101,
      seen: ["private-event"],
      startedAt: new Date(now - 60000).toISOString(),
      runs: [now - 7200000, now - 60000],
      noProgress: 0,
      inputTokens: 120,
      outputTokens: 30,
      inputTokensKnown: true,
      outputTokensKnown: true,
      summary: "private-summary",
    },
  },
};
it("projects standby/configuration, live process observations and bounded usage without private state", () => {
  const result = projectHeadless(config, state, now, () => true);
  expect(result.lanes).toHaveLength(2);
  expect(result.lanes.find((r) => r.lane === "coordinator")?.status).toBe(
    "paused",
  );
  expect(result.lanes.some((r) => r.lane === "C")).toBe(false);
  expect(result.lanes.some((r) => r.lane === "visual")).toBe(false);
  const b = result.lanes.find((r) => r.lane === "B");
  expect(b).toMatchObject({
    status: "running",
    configuredModel: "configured-test-model",
    observedModel: null,
    sessionId: "synthetic-session",
    usage: { inputTokens: 120, outputTokens: 30, runsLastHour: 1 },
  });
  expect(result.lanes[0]?.configuredModel).toBe("CLI default (unspecified)");
  expect(JSON.stringify(result)).not.toMatch(
    /private-|allowedTasks|binary|confirmedStopped/,
  );
  expect(result.budgets?.maxParallel).toBe(4);
});
it("does not claim model/process activity from stale heartbeats, dead or inaccessible PIDs", () => {
  for (const alive of [false, null]) {
    expect(
      projectHeadless(config, state, now, () => alive).lanes[1]?.status,
    ).toBe("stale");
  }
  const stale = projectHeadless(config, state, now + 60000, () => true);
  expect(stale.state).toBe("stale");
  expect(stale.lanes[1]?.status).toBe("stale");
  expect(
    projectHeadless(config, { ...state, running: false }, now, () => true)
      .lanes[1]?.status,
  ).toBe("stale");
  expect(projectHeadless(config, null, now).lanes[1]?.status).toBe("idle");
  expect(projectHeadless(null, null, now).state).toBe("not-started");
});

it("keeps an intentionally stopped supervisor stopped after its final heartbeat ages", () => {
  const stopped = { ...state, running: false, draining: true, records: {} };
  for (const elapsed of [0, 60000, 86400000])
    expect(projectHeadless(config, stopped, now + elapsed).state).toBe(
      "stopped",
    );
  expect(
    projectHeadless(config, { ...stopped, running: true }, now + 60000).state,
  ).toBe("stale");
});

it("distinguishes absent supervisor state from unreadable or corrupt private state", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-sessions-"));
  try {
    expect((await readHeadless(root)).state).toBe("not-started");

    await writeFile(join(root, "config.json"), JSON.stringify(config));
    expect((await readHeadless(root)).lanes[1]?.configuredModel).toBe(
      "configured-test-model",
    );
    await writeFile(join(root, "state.json"), "private-invalid-json");
    const broken = await readHeadless(root);
    expect(broken.state).toBe("unavailable");
    expect(JSON.stringify(broken)).not.toContain("private-invalid-json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("labels configured harness/model separately from legacy native observations", () => {
  const changed: Config = {
    ...config,
    lanes: {
      B: {
        enabled: true,
        harness: "pi",
        piPermissions: "no-tools",
        sessionEpoch: "new",
        piModel: { provider: "synthetic", id: "fixture" },
      },
    },
  };
  const b = projectHeadless(changed, state, now, () => true).lanes.find(
    (r) => r.lane === "B",
  );
  expect(b).toMatchObject({
    configuredHarness: "pi",
    observedHarness: "codex",
    configuredModel: "synthetic/fixture",
    observedModel: null,
  });
});

it("projects only fixed reload outcomes and safe error codes", () => {
  const observed = {
    ...state,
    configReload: {
      outcome: "invalid" as const,
      errorCode: "INVALID_CONFIG",
      evaluatedAt: new Date(now).toISOString(),
      private: "SECRET_SENTINEL",
    },
  };
  expect(projectHeadless(config, observed, now).configReload).toEqual({
    outcome: "invalid",
    errorCode: "INVALID_CONFIG",
    evaluatedAt: new Date(now).toISOString(),
  });
  observed.configReload.errorCode = "SECRET_SENTINEL";
  expect(
    JSON.stringify(projectHeadless(config, observed, now).configReload),
  ).not.toContain("SECRET_SENTINEL");
});

it("retains runtime reload errors while disk JSON is malformed and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-reload-reader-"));
  try {
    const checkedAt = new Date().toISOString();
    await writeFile(
      join(root, "state.json"),
      JSON.stringify({
        ...state,
        checkedAt,
        configReload: {
          outcome: "invalid",
          errorCode: "INVALID_CONFIG",
          evaluatedAt: checkedAt,
        },
      }),
    );
    await writeFile(join(root, "config.json"), "{PRIVATE_INVALID_SENTINEL");
    const broken = await readHeadless(root);
    expect(broken.state).toBe("running");
    expect(broken.checkedAt).toBe(checkedAt);
    expect(broken.diskConfigAvailable).toBe(false);
    expect(broken.configReload?.errorCode).toBe("INVALID_CONFIG");
    expect(broken.lanes.find((lane) => lane.lane === "B")?.task).toBe("P1-06");
    expect(JSON.stringify(broken)).not.toContain("PRIVATE_INVALID_SENTINEL");
    await writeFile(join(root, "config.json"), JSON.stringify(config));
    const recovered = await readHeadless(root);
    expect(recovered.diskConfigAvailable).toBe(true);
    expect(recovered.checkedAt).toBe(checkedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("shows loaded budgets and a precise hourly wait instead of implying the configured limit is active", () => {
  const now = Date.now();
  const cfg = structuredClone(config);
  const runtime = structuredClone(state);
  runtime.checkedAt = new Date(now).toISOString();
  runtime.held = [];
  runtime.scheduling = {
    fingerprint: "a".repeat(64),
    allowedTasks: [],
    enabledLanes: ["coordinator"],
    maxParallel: 4,
    maxRunsPerHour: 2,
    maxRunMinutes: 25,
    intervalSeconds: 10,
  };
  const base = Object.values(runtime.records)[0];
  if (!base) throw Error("Fixture");
  runtime.records = {
    coordinator: {
      ...base,
      key: "coordinator",
      lane: "coordinator",
      status: "idle",
      runs: [now - 10000],
    },
  };
  runtime.retiredRuns = { coordinator: [now - 20000] };
  const projected = projectHeadless(
    { ...cfg, maxRunsPerHour: 60 },
    runtime,
    now,
    () => false,
  );
  expect(
    projected.lanes.find((l) => l.lane === "coordinator")?.usage.runsLastHour,
  ).toBe(2);
  expect(projected.budgetsSource).toBe("loaded");
  expect(projected.budgets?.maxRunsPerHour).toBe(2);
  expect(
    projected.lanes.find((l) => l.lane === "coordinator")?.scheduling,
  ).toMatchObject({
    code: "RATE_LIMITED",
    nextEligibleAt: new Date(now - 20000 + 3600000).toISOString(),
  });
});

it("keeps unreported and legacy usage unknown while preserving explicitly reported zero", () => {
  const missing = structuredClone(state);
  const record = missing.records.b;
  if (!record) throw Error("Missing fixture");
  delete record.inputTokensKnown;
  delete record.outputTokensKnown;
  record.inputTokens = 0;
  record.outputTokens = 0;
  const unknown = projectHeadless(config, missing, now, () => true).lanes.find(
    (r) => r.lane === "B",
  );
  expect(unknown?.usage).toMatchObject({
    inputTokens: null,
    outputTokens: null,
  });
  record.inputTokensKnown = true;
  record.outputTokensKnown = true;
  expect(
    projectHeadless(config, missing, now, () => true).lanes.find(
      (r) => r.lane === "B",
    )?.usage,
  ).toMatchObject({ inputTokens: 0, outputTokens: 0 });
});

it("shows no pause for a task that moved to another lane, as the scheduler sees it", () => {
  const paused = structuredClone(state);
  const record = paused.records.b;
  if (!record) throw Error("Missing fixture");
  Object.assign(record, { status: "paused", pauseKind: "failure" });
  delete record.pid;
  const lane = (
    owners: Array<[string, string]> | null,
    cfg: Config = config,
    value: State = paused,
  ) =>
    projectHeadless(
      cfg,
      value,
      now,
      () => false,
      [],
      new Set(),
      owners && new Map(owners),
    ).lanes.find((l) => l.lane === "B");
  // Still its task, or no board to ask: the operator has to decide.
  expect(lane([["P1-06", "B"]])?.status).toBe("paused");
  expect(lane(null)?.status).toBe("paused");
  // Not on the board any more: nothing says that somebody else took it over.
  expect(lane([])?.status).toBe("paused");
  // Moved to another lane: nothing to retry here.
  expect(lane([["P1-06", "other"]])).toMatchObject({
    status: "idle",
    pauseKind: null,
  });
  // A reviewer never owns what it reviews.
  expect(
    lane([["P1-06", "other"]], { ...config, reviewers: ["B"] })?.status,
  ).toBe("paused");
  // Processes that may still be alive block the lane whoever owns the task.
  const left = structuredClone(paused);
  Object.assign(left.records.b ?? {}, { cleanupUnverified: true });
  expect(lane([["P1-06", "other"]], config, left)?.status).toBe("paused");
});

it("reports an instance-wide hold on every lane instead of an empty held list", () => {
  const instanceHeld = {
    ...state,
    held: [] as State["held"],
    instanceHeld: true,
    records: {},
  };
  const result = projectHeadless(config, instanceHeld, now, () => true);
  expect(result.instanceHeld).toBe(true);
  expect(result.held).toEqual([]);
  for (const lane of result.lanes) {
    expect(lane.status).toBe("paused");
    expect(lane.scheduling.code).toBe("LANE_HELD");
    expect(lane.reason).toMatch(/^Operator hold/);
  }
  const laneHeld = projectHeadless(
    config,
    { ...instanceHeld, instanceHeld: false, held: ["B"] },
    now,
    () => true,
  );
  expect(laneHeld.instanceHeld).toBe(false);
  expect(laneHeld.lanes.find((lane) => lane.lane === "B")?.status).toBe(
    "paused",
  );
  expect(
    laneHeld.lanes.find((lane) => lane.lane === "coordinator")?.status,
  ).toBe("idle");
});

it("shows a lane as stale when its pid probe fails with EPERM instead of claiming it is running", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-eperm-headless-"));
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  });
  try {
    await writeFile(join(root, "config.json"), JSON.stringify(config));
    await writeFile(
      join(root, "state.json"),
      JSON.stringify({ ...state, checkedAt: new Date().toISOString() }),
    );
    const result = await readHeadless(root);
    expect(result.lanes.find((r) => r.lane === "B")?.status).toBe("stale");
  } finally {
    kill.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("exposes the intentional-stop marker from desired.json, bounded and symlink-safe", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-desired-"));
  const at = "2026-11-08T00:59:00.000Z";
  const write = (value: unknown) =>
    writeFile(join(root, "desired.json"), JSON.stringify(value));
  try {
    await writeFile(join(root, "state.json"), JSON.stringify(state));
    expect((await readHeadless(root)).intentionalStop).toBeNull();
    await write({
      version: 1,
      desiredRunning: false,
      reason: "intentional-stop",
      at,
    });
    expect((await readHeadless(root)).intentionalStop).toEqual({ at });
    // A start, a rollout, a wrong shape or a bad time is not a stop marker.
    for (const value of [
      { version: 1, desiredRunning: true, reason: "start", at },
      { version: 1, desiredRunning: true, reason: "intentional-stop", at },
      { version: 1, desiredRunning: false, reason: "intentional-stop" },
      {
        version: 1,
        desiredRunning: false,
        reason: "intentional-stop",
        at: "not a date",
      },
      {
        version: 1,
        desiredRunning: false,
        reason: "intentional-stop",
        at: { PRIVATE: 1 },
      },
      [],
      "text",
    ]) {
      await write(value);
      expect((await readHeadless(root)).intentionalStop).toBeNull();
    }
    // Oversized or hostile content is ignored, never forwarded.
    await writeFile(
      join(root, "desired.json"),
      JSON.stringify({
        desiredRunning: false,
        reason: "intentional-stop",
        at,
        pad: "x".repeat(64 * 1024),
      }),
    );
    const big = await readHeadless(root);
    expect(big.intentionalStop).toBeNull();
    expect(big.state).not.toBe("unavailable");
    await rm(join(root, "desired.json"));
    await writeFile(
      join(root, "elsewhere.json"),
      JSON.stringify({
        desiredRunning: false,
        reason: "intentional-stop",
        at,
      }),
    );
    await symlink(join(root, "elsewhere.json"), join(root, "desired.json"));
    const linked = await readHeadless(root);
    expect(linked.intentionalStop).toBeNull();
    expect(JSON.stringify(linked)).not.toContain("PRIVATE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("records budgets as numbers or null, never undefined or NaN, whatever the state file holds", async () => {
  const { normalizeState } = await import("./headless.ts");
  const loaded = normalizeState({
    ...state,
    scheduling: {
      fingerprint: "a".repeat(64),
      allowedTasks: "nope",
      enabledLanes: [1, "coordinator"],
      maxRunsPerHour: 4,
      maxRunMinutes: 10,
      intervalSeconds: 10,
      maxParallel: "many",
    },
  });
  expect(loaded?.scheduling?.allowedTasks).toEqual([]);
  expect(loaded?.scheduling?.enabledLanes).toEqual(["coordinator"]);
  const result = projectHeadless(config, loaded, now, () => true);
  expect(result.budgets).toEqual({
    maxParallel: null,
    maxRunsPerHour: 4,
    maxRunMinutes: 10,
    intervalSeconds: 10,
  });
  expect(normalizeState({ ...state, scheduling: [] })?.scheduling).toBe(
    undefined,
  );
  const bare = { ...config, maxParallel: Number.NaN } as unknown as Config;
  delete (bare as unknown as Record<string, unknown>).maxRunMinutes;
  expect(projectHeadless(bare, null, now).budgets).toEqual({
    maxParallel: null,
    maxRunsPerHour: 20,
    maxRunMinutes: null,
    intervalSeconds: 10,
  });
  expect(JSON.stringify(result.budgets)).not.toMatch(/NaN|undefined/);
});

const laneRecord = (task: string, day: number, extra: object) => ({
  key: `B:${task}`,
  lane: "B",
  task,
  cwd: "/synthetic",
  status: "idle" as const,
  reason: "Turn complete",
  seen: [],
  runs: [] as number[],
  noProgress: 0,
  inputTokens: 0,
  outputTokens: 0,
  startedAt: `2026-11-0${day}T00:00:00Z`,
  ...extra,
});
const withRecords = (records: ReturnType<typeof laneRecord>[]): State => ({
  ...state,
  held: [],
  records: Object.fromEntries(records.map((r) => [r.key, r])),
});
const laneB = (value: State, lanes: Config = config) =>
  projectHeadless(lanes, value, now, () => true).lanes.find(
    (l) => l.lane === "B",
  );

it("keeps reporting an older paused task after a newer one completed", () => {
  const paused = laneRecord("P1-01", 1, {
    status: "paused",
    reason: "CLI run failed",
  });
  expect(
    laneB(withRecords([paused, laneRecord("P1-02", 2, {})])),
  ).toMatchObject({
    status: "paused",
    task: "P1-01",
    reason: "CLI run failed",
    scheduling: { code: "FAILURE_PAUSED" },
  });
  // A live run is still what the lane is doing now.
  const running = laneRecord("P1-03", 3, { status: "running", pid: 7 });
  expect(laneB(withRecords([paused, running]))).toMatchObject({
    status: "running",
    task: "P1-03",
  });
});

it("names why a lane is paused, and counts waiting notes without their text", () => {
  const code = (pauseKind: string) =>
    laneB(
      withRecords([laneRecord("P1-01", 1, { status: "paused", pauseKind })]),
    )?.scheduling.code;
  expect(code("decision")).toBe("DECISION_PAUSED");
  expect(code("no-progress")).toBe("NO_PROGRESS_PAUSED");
  expect(code("failure")).toBe("FAILURE_PAUSED");
  const value = {
    ...withRecords([laneRecord("P1-01", 1, { reason: "Operator hold" })]),
    held: ["B"],
    notices: { B: ["a private note", "another"] },
    noticeQueuedAt: { B: "2026-01-01T00:00:00.000Z" },
  };
  const lane = laneB(value);
  expect(lane).toMatchObject({
    reason: "Operator hold",
    waitingNotes: { count: 2, since: "2026-01-01T00:00:00.000Z" },
  });
  expect(JSON.stringify(lane)).not.toContain("private note");
});

it("ignores a pause left on an accepted task unless its cleanup is unverified", () => {
  const status = (extra: Record<string, unknown>) =>
    projectHeadless(
      config,
      withRecords([
        laneRecord("P1-01", 1, { status: "paused", ...extra }),
        laneRecord("P1-02", 2, {}),
      ]),
      now,
      () => null,
      [],
      new Set(["P1-01"]),
    ).lanes.find((lane) => lane.lane === "B");
  expect(status({})).toMatchObject({ status: "idle", task: "P1-02" });
  // Neither may a pause whose processes were never proven gone be hidden.
  for (const unverified of [
    { cleanupUnverified: true },
    { pid: 7 },
    { processGroupId: 7 },
  ])
    expect(status(unverified)).toMatchObject({
      status: "paused",
      task: "P1-01",
    });
  // Also when it is the last thing the lane did.
  const last = (extra: Record<string, unknown>) =>
    projectHeadless(
      config,
      withRecords([laneRecord("P1-01", 1, { status: "paused", ...extra })]),
      now,
      () => null,
      [],
      new Set(["P1-01"]),
    ).lanes.find((lane) => lane.lane === "B");
  expect(last({})).toMatchObject({
    status: "idle",
    scheduling: { code: "NO_PENDING_EVENT" },
  });
  expect(last({ pid: 7 })?.status).toBe("paused");
});

it("rate limits a lane by its own hourly cap when it has one", () => {
  const runs = [now - 2000, now - 1000];
  const value = {
    ...withRecords([laneRecord("P1-01", 1, { runs })]),
    scheduling: {
      fingerprint: "f",
      allowedTasks: [],
      enabledLanes: ["B"],
      maxParallel: 4,
      maxRunsPerHour: 10,
      maxRunMinutes: 25,
      intervalSeconds: 10,
    },
  } as State;
  const capped = {
    ...config,
    lanes: { ...config.lanes, B: { enabled: true, maxRunsPerHour: 2 } },
  };
  expect(laneB(value, capped)?.scheduling).toMatchObject({
    code: "RATE_LIMITED",
    nextEligibleAt: new Date(now - 2000 + 3600000).toISOString(),
  });
  expect(laneB(value)?.scheduling.code).toBe("NO_PENDING_EVENT");
});

it("says why an agent is paused, and nothing when it is not", () => {
  const kind = (extra: object, held: string[] = []) => {
    const value = structuredClone(state);
    value.held = held as typeof value.held;
    Object.assign(value.records.b as object, { status: "paused" }, extra);
    return projectHeadless(config, value, now, () => false).lanes.find(
      (lane) => lane.lane === "B",
    )?.pauseKind;
  };
  expect(kind({ pauseKind: "failure" })).toBe("failure");
  expect(kind({ pauseKind: "no-progress" })).toBe("no-progress");
  expect(kind({ pauseKind: "decision" })).toBe("decision");
  // Recorded before pauses had kinds; the controls treat it as a failure too.
  expect(kind({})).toBe("failure");
  expect(kind({ pauseKind: "failure" }, ["B"])).toBe("operator");
  expect(kind({ status: "idle" })).toBeNull();
});

it("says how the last run ended without a field for its private log", () => {
  const lane = (extra: object) => {
    const value = structuredClone(state);
    Object.assign(value.records.b as object, extra);
    const result = projectHeadless(config, value, now, () => false);
    return result.lanes.find((l) => l.lane === "B");
  };
  const ended = { status: "paused", pauseKind: "failure", pid: undefined };
  const failed = lane({
    ...ended,
    exitCode: 1,
    exitSignal: "SIGKILL",
    failureLog: "failure-logs/synthetic.log",
  });
  expect(failed?.lastExit).toEqual({ code: 1, signal: "SIGKILL" });
  expect(JSON.stringify(failed)).not.toContain("failure-logs");
  expect(lane({ ...ended, exitCode: 7 })?.lastExit).toEqual({
    code: 7,
    signal: null,
  });
  expect(lane(ended)?.lastExit).toBeNull();
  expect(
    lane({ ...ended, exitCode: 1, exitSignal: "<b>" })?.lastExit?.signal,
  ).toBeNull();
});

it("explains a lane by its entry that is in line, not by a blocked one", () => {
  const entry = (task: string, reason: string, position: number | null) => ({
    key: task,
    lane: "B",
    taskId: task,
    reason,
    position,
  });
  const value = {
    ...state,
    records: {},
    queue: {
      version: 1,
      evaluatedAt: now,
      selected: [],
      queue: [
        entry("P1-01", "DEPENDENCY_WAITING", null),
        entry("P1-02", "COORDINATOR_RESERVED", 1),
      ],
    },
  } as unknown as State;
  expect(laneB(value)?.scheduling).toMatchObject({
    code: "COORDINATOR_RESERVED",
    position: 1,
  });
});

it("tells a run the operator cancelled from one that failed", () => {
  const lane = (extra: object) =>
    laneB(
      withRecords([
        laneRecord("P1-01", 1, {
          status: "paused",
          pauseKind: "failure",
          runId: "run-2",
          ...extra,
        }),
      ]),
    );
  expect(lane({ cancelledRun: "run-2" })).toMatchObject({
    pauseKind: "failure",
    cancelled: true,
    cleanupUnverified: false,
  });
  expect(lane({ cancelledRun: "run-1" })?.cancelled).toBe(false);
  expect(lane({})?.cancelled).toBe(false);
  expect(lane({ status: "idle", cancelledRun: "run-2" })?.cancelled).toBe(
    false,
  );
  expect(lane({ cleanupUnverified: true })?.cleanupUnverified).toBe(true);
});
