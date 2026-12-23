import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { evaluateWatchdog } from "./policy.ts";
import { readHealth, settings } from "./runner.ts";
import { checkWatchdog } from "./service.ts";

it("projects private health without raw notices, tolerates missing config and checks notice-only", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-health-input-"));
  try {
    await mkdir(store, { mode: 0o700, recursive: true });
    const now = Date.now();
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: process.pid,
        running: true,
        checkedAt: new Date(now).toISOString(),
        held: [],
        notices: { coordinator: ["PRIVATE_SENTINEL"] },
        records: {
          a: {
            lane: "coordinator",
            status: "running",
            pid: process.pid,
            startedAt: new Date(now).toISOString(),
          },
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: false }),
      { mode: 0o600 },
    );
    const input = await readHealth(store, now);
    expect(input.supervisor.alive).toBe("alive");
    expect(input.children).toEqual([{ pid: process.pid, alive: "alive" }]);
    expect(input.desiredRunning).toBe(false);
    expect(input.config).toEqual({ loaded: null, disk: null });
    expect(input.coordinator.oldestUnhandledAt).toBeNull();
    expect(JSON.stringify(input)).not.toContain("PRIVATE_SENTINEL");
    let recoveryCalls = 0;
    const result = await checkWatchdog({
      directory: join(store, "watchdog"),
      settings,
      signal: new AbortController().signal,
      readInput: async () => input,
      notify: async () => null,
      requestRecovery: async () => {
        recoveryCalls++;
      },
    });
    expect(result?.recovery).toBe("none");
    expect(recoveryCalls).toBe(0);
    const persisted = JSON.parse(
      await readFile(join(store, "watchdog/latest.json"), "utf8"),
    );
    expect(persisted.nextCheck - persisted.checkedAt).toBe(180000);
    await writeFile(join(store, "state.json"), "{PRIVATE_SENTINEL", {
      mode: 0o600,
    });
    const missing = await readHealth(store, now);
    expect(missing.supervisor.alive).toBe("unknown");
    expect(missing.children).toEqual([]);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("keeps partially shaped private snapshots unknown-safe", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-invalid-health-"));
  try {
    await mkdir(store, { mode: 0o700, recursive: true });
    for (const decoded of [
      null,
      [],
      "bad",
      { records: { bad: null } },
      { records: { p: { lane: "B", status: "paused" } } },
      {
        pid: "secret",
        held: "secret",
        scheduling: { fingerprint: "PRIVATE_SENTINEL" },
        records: { p: { lane: "INVALID", status: "running", pid: -1 } },
      },
    ]) {
      await writeFile(join(store, "state.json"), JSON.stringify(decoded), {
        mode: 0o600,
      });
      const result = await readHealth(store);
      expect(result.supervisor.alive).toBe("unknown");
      expect(result.config.loaded).toBeNull();
      expect(result.children).toEqual(
        typeof decoded === "object" && decoded !== null && "pid" in decoded
          ? [{ pid: null, alive: "unknown" }]
          : [],
      );
      expect(
        result.lanePauses?.every((pause) => pause.reason === "unknown"),
      ).toBe(true);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SENTINEL");
    }
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("observes new running sessions beyond historical prefixes and ignores superseded lane pauses", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-health-history-"));
  try {
    await mkdir(store, { mode: 0o700, recursive: true });
    const now = 900000;
    const records: Record<string, unknown> = Object.fromEntries(
      Array.from({ length: 130 }, (_, index) => [
        `review-${index}`,
        {
          lane: "reviewer",
          status: "idle",
          startedAt: new Date(index).toISOString(),
        },
      ]),
    );
    records.oldA = {
      lane: "coordinator",
      status: "paused",
      startedAt: new Date(1000).toISOString(),
    };
    records.currentA = {
      lane: "coordinator",
      status: "running",
      pid: 501,
      startedAt: new Date(800000).toISOString(),
    };
    records.currentB = {
      lane: "B",
      status: "paused",
      startedAt: new Date(810000).toISOString(),
    };
    // Enumeration order is not a reliable proxy for the newest session.
    records.oldB = {
      lane: "B",
      status: "idle",
      startedAt: new Date(2000).toISOString(),
    };
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: 500,
        running: true,
        checkedAt: new Date(now).toISOString(),
        held: ["B"],
        records,
      }),
      { mode: 0o600 },
    );
    const input = await readHealth(store, now, () => "alive");
    expect(input.children).toEqual([{ pid: 501, alive: "alive" }]);
    expect(input.coordinator.turnStartedAt).toBe(800000);
    expect(input.lanePauses).toEqual([{ lane: "B", reason: "operator" }]);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("projects real queue, planning, steering and operation ages while preserving budget waits and intentional stop", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-orchestration-"));
  try {
    await mkdir(store, { mode: 0o700, recursive: true });
    await mkdir(join(store, "commands"), {
      mode: 0o700,
      recursive: true,
    });
    const now = 900000;
    const state = {
      running: true,
      pid: 500,
      checkedAt: new Date(now).toISOString(),
      held: [],
      records: {
        b: {
          lane: "B",
          task: "P1-12",
          status: "running",
          pid: 501,
          startedAt: new Date(850000).toISOString(),
        },
      },
      scheduling: { maxParallel: 4 },
      attention: { oldestUnhandledAt: 0, planningSince: 0, backlog: 2 },
      queue: {
        version: 1,
        queue: [
          {
            key: "reviewer:review",
            lane: "reviewer",
            taskId: "P1-12",
            status: "eligible",
            reason: "ELIGIBLE",
            components: { enqueue: 0 },
          },
          {
            key: "coordinator:control",
            lane: "coordinator",
            taskId: "coordinator:control",
            status: "blocked",
            reason: "RATE_LIMITED",
            components: { enqueue: 0 },
          },
          {
            key: "B:dependent",
            lane: "B",
            taskId: "P1-12",
            status: "blocked",
            reason: "DEPENDENCY_WAITING",
            components: { enqueue: 0 },
          },
        ],
      },
    };
    const saveState = () =>
      writeFile(join(store, "state.json"), JSON.stringify(state), {
        mode: 0o600,
      });
    await saveState();
    const desired = join(store, "desired.json");
    await writeFile(desired, JSON.stringify({ desiredRunning: true }), {
      mode: 0o600,
    });
    for (const [id, operationState] of [
      ["00000000-0000-4000-8000-000000000001", "queued"],
    ])
      await writeFile(
        join(store, "commands", `${id}.json`),
        JSON.stringify({
          version: 1,
          id,
          action: "rollout",
          state: operationState,
          at: new Date(0).toISOString(),
          text: "PRIVATE_SENTINEL",
        }),
        { mode: 0o600 },
      );
    let input = await readHealth(store, now, () => "alive");
    expect(input.availableCapacity).toBe(3);
    expect(input.availableSignals).toEqual([
      "queue",
      "capacity",
      "oldest steering",
      "operations",
    ]);
    expect(
      input.queue.find((entry) => entry.id === "coordinator:planning")?.state,
    ).toBe("rate");
    expect(
      input.queue.find((entry) => entry.id === "coordinator:control")?.state,
    ).toBe("rate");
    expect(
      input.queue.find((entry) => entry.id === "B:dependent"),
    ).toMatchObject({ state: "dependency", lastProgressAt: 850000 });
    expect(
      input.pendingOperations?.map((operation) => operation.state),
    ).toEqual(["queued"]);
    expect(JSON.stringify(input)).not.toContain("PRIVATE_SENTINEL");
    // A consumed command whose file a fault left behind is not queued.
    Object.assign(state, {
      commands: ["00000000-0000-4000-8000-000000000001.json"],
    });
    await saveState();
    expect(
      (await readHealth(store, now, () => "alive")).pendingOperations,
    ).toEqual([]);
    Object.assign(state, { commands: [] });
    await saveState();
    let result = evaluateWatchdog(input, null, {
      ...settings,
      startupGraceMs: 0,
    });
    expect(result.observations.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "review-stalled",
        "steering-stalled",
        "operation-stalled",
        "wait-rate",
      ]),
    );
    expect(result.observations.map((entry) => entry.code)).not.toContain(
      "eligible-stalled",
    );
    state.queue.queue = state.queue.queue.filter(
      (entry) => entry.lane !== "coordinator",
    );
    await saveState();
    input = await readHealth(store, now, () => "alive");
    result = evaluateWatchdog(input, null, { ...settings, startupGraceMs: 0 });
    expect(result.observations).toContainEqual({
      code: "eligible-stalled",
      subject: "coordinator:planning",
      since: 0,
    });
    await writeFile(desired, JSON.stringify({ desiredRunning: false }), {
      mode: 0o600,
    });
    result = evaluateWatchdog(
      await readHealth(store, now, () => "alive"),
      null,
      { ...settings, startupGraceMs: 0 },
    );
    expect(result.notice).toBeNull();
    expect(result.recovery).toBe("none");
    expect(result.observations).toEqual([
      { code: "intentional-stop", subject: null, since: null },
    ]);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("keeps malformed or unsafe health sources unavailable instead of inventing queue authority", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-unknown-"));
  try {
    await mkdir(store, { mode: 0o700, recursive: true });
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        scheduling: { maxParallel: "4" },
        records: {},
        attention: {
          oldestUnhandledAt: "PRIVATE_SENTINEL",
          planningSince: -1,
          backlog: 1,
        },
        queue: {
          version: 1,
          queue: [
            null,
            {
              key: "bad",
              lane: "B",
              taskId: "P1-01",
              status: "blocked",
              reason: "PRIVATE_SENTINEL",
              components: { enqueue: 0 },
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const foreign = join(store, "foreign");
    await mkdir(foreign, { mode: 0o700, recursive: true });
    await symlink(foreign, join(store, "commands"));
    const input = await readHealth(store, 900000, () => "unknown");
    expect(input.queue).toEqual([]);
    expect(input.availableCapacity).toBeNull();
    expect(input.coordinator.oldestUnhandledAt).toBeNull();
    expect(input.pendingOperations).toBeUndefined();
    expect(input.availableSignals).toEqual([]);
    expect(JSON.stringify(input)).not.toContain("PRIVATE_SENTINEL");
    await rm(join(store, "commands"));
    await mkdir(join(store, "commands"), {
      mode: 0o700,
      recursive: true,
    });
    const id = "00000000-0000-4000-8000-000000000001";
    const target = join(foreign, "private-operation.json");
    await writeFile(
      target,
      JSON.stringify({
        version: 1,
        id,
        action: "rollout",
        state: "queued",
        at: new Date(0).toISOString(),
        text: "PRIVATE_SENTINEL",
      }),
      { mode: 0o600 },
    );
    await symlink(target, join(store, "commands", `${id}.json`));
    const symlinked = await readHealth(store, 900000, () => "unknown");
    expect(symlinked.pendingOperations).toBeUndefined();
    expect(symlinked.availableSignals).not.toContain("operations");
    expect(await readFile(target, "utf8")).toContain("PRIVATE_SENTINEL");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("does not silently project a completed-operation prefix when bounded operation coverage overflows", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-operation-cap-"));
  try {
    await mkdir(join(store, "commands"), {
      mode: 0o700,
      recursive: true,
    });
    for (let index = 0; index < 65; index++) {
      const id = `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
      await writeFile(
        join(store, "commands", `${id}.json`),
        JSON.stringify({
          version: 1,
          id,
          action: "rollout",
          state: index === 64 ? "queued" : "completed",
          at: new Date(0).toISOString(),
        }),
        { mode: 0o600 },
      );
    }
    const input = await readHealth(store, 900000, () => "unknown");
    expect(input.pendingOperations).toBeUndefined();
    expect(input.availableSignals).not.toContain("operations");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

import { execFileSync, spawnSync } from "node:child_process";
import { controlDirectory } from "../../control.ts";

it("resolves CLI health from the shared Git common directory or explicit absolute override", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-watchdog-cli-store-"));
  try {
    const primary = join(root, "primary");
    const linked = join(root, "linked");
    const environment = { ...process.env };
    delete environment.CREWPLANE_COORD_DIR;
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        encoding: "utf8",
        stdio: "pipe",
        env: {
          ...environment,
          GIT_AUTHOR_NAME: "Synthetic",
          GIT_COMMITTER_NAME: "Synthetic",
          GIT_AUTHOR_EMAIL: "synthetic@example.invalid",
          GIT_COMMITTER_EMAIL: "synthetic@example.invalid",
        },
      });
    git("init", "--initial-branch=main", primary);
    git(
      "-C",
      primary,
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "chore: synthetic fixture",
    );
    git(
      "-C",
      primary,
      "worktree",
      "add",
      "-b",
      "synthetic-linked",
      linked,
      "HEAD",
    );
    const sharedBase = join(root, "state-a");
    const overrideBase = join(root, "state-b");
    const controlIn = (base: string, project: string) =>
      controlDirectory(project, { CREWPLANE_STATE_DIR: base });
    for (const [directory, source] of [
      [controlIn(sharedBase, primary), "git-common"],
      [controlIn(overrideBase, primary), "explicit-override"],
      [controlIn(sharedBase, linked), "wrong-worktree-local"],
    ] as const) {
      await mkdir(join(directory, "watchdog"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        join(directory, "watchdog/latest.json"),
        JSON.stringify({ source }),
        { mode: 0o600 },
      );
    }
    const script = fileURLToPath(new URL("./runner.ts", import.meta.url));
    const run = (env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [script, "status"], {
        cwd: linked,
        env,
        encoding: "utf8",
      });
    // Status adds staleness; a record without a check time counts as stale.
    const unchecked = { stale: true, ageSeconds: null };
    const shared = run({ ...environment, CREWPLANE_STATE_DIR: sharedBase });
    expect(shared.status).toBe(0);
    expect(JSON.parse(shared.stdout)).toEqual({
      source: "git-common",
      ...unchecked,
    });
    const explicit = run({
      ...environment,
      CREWPLANE_STATE_DIR: overrideBase,
    });
    expect(explicit.status).toBe(0);
    expect(JSON.parse(explicit.stdout)).toEqual({
      source: "explicit-override",
      ...unchecked,
    });
    // The board location override never redirects control state.
    const board = run({
      ...environment,
      CREWPLANE_STATE_DIR: sharedBase,
      CREWPLANE_COORD_DIR: join(root, "attacker-store"),
    });
    expect(JSON.parse(board.stdout)).toEqual({
      source: "git-common",
      ...unchecked,
    });
    const invalid = run({
      ...environment,
      CREWPLANE_STATE_DIR: "relative-state",
    });
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("delivers only safe fault metadata and a bounded nudge, respects intentional stops and refuses symlinked control directories", async () => {
  const { deliverNotice } = await import("./runner.ts");
  const { readdir } = await import("node:fs/promises");
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-delivery-"));
  try {
    await mkdir(store, { mode: 0o700, recursive: true });
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: false }),
      { mode: 0o600 },
    );
    await deliverNotice(store, {
      key: "PRIVATE_SENTINEL",
      codes: ["eligible-stalled", "PRIVATE_SENTINEL"],
      nudge: ["new"],
    });
    expect(
      await readFile(join(store, "watchdog/notice.json"), "utf8"),
    ).not.toContain("PRIVATE_SENTINEL");
    await expect(readdir(join(store, "commands"))).rejects.toThrow();
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({ running: true, generation: "test-generation" }),
      { mode: 0o600 },
    );
    // Without a new problem only the notice file is written.
    await deliverNotice(store, { key: "ignored", codes: ["eligible-stalled"] });
    await expect(readdir(join(store, "commands"))).rejects.toThrow();
    await deliverNotice(store, {
      key: "ignored",
      codes: ["eligible-stalled"],
      nudge: ["new"],
    });
    const files = await readdir(join(store, "commands"));
    expect(files).toHaveLength(1);
    const command = JSON.parse(
      await readFile(join(store, "commands", String(files[0])), "utf8"),
    );
    expect(command).toMatchObject({ action: "nudge", lane: "coordinator" });
    expect(command.text).not.toMatch(/PRIVATE|retry --|resume --/);
    await rm(join(store, "commands"), { recursive: true });
    await mkdir(join(store, "outside"));
    await symlink(join(store, "outside"), join(store, "commands"));
    await expect(
      deliverNotice(store, {
        key: "ignored",
        codes: ["eligible-stalled"],
        nudge: ["new"],
      }),
    ).rejects.toThrow("Unsafe");
    expect(await readdir(join(store, "outside"))).toEqual([]);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("detects quiescent ready handoffs awaiting coordinator disposition without inventing a task assignment", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-disposition-health-"));
  try {
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: process.pid,
        running: true,
        checkedAt: new Date(900000).toISOString(),
        held: [],
        records: {},
        scheduling: { maxParallel: 4 },
        attention: {
          oldestUnhandledAt: null,
          planningSince: null,
          backlog: 0,
          oldestReadyAt: 0,
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    const input = await readHealth(store, 900000, () => "alive");
    expect(
      evaluateWatchdog(input, null, { ...settings, startupGraceMs: 0 }).codes,
    ).toContain("review-stalled");
    expect(
      input.queue.find((q) => q.id === "coordinator:disposition")?.state,
    ).toBe("review");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("projects schedule overflow as configuration blocked while retaining real command and partial coverage", async () => {
  const store = await mkdtemp(join(tmpdir(), "watchdog-schedule-overflow-"));
  try {
    await mkdir(join(store, "commands"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(store, "commands/00000000-0000-4000-8000-000000000001.json"),
      JSON.stringify({ action: "stop", at: new Date(0).toISOString() }),
      { mode: 0o600 },
    );
    const row = {
      key: "B:overflow",
      lane: "B",
      taskId: "CP-06",
      status: "blocked",
      reason: "SCHEDULE_INPUT_OVERFLOW",
      components: { enqueue: 0 },
    };
    const save = (rows: unknown[]) =>
      writeFile(
        join(store, "state.json"),
        JSON.stringify({ queue: { version: 1, queue: rows } }),
        { mode: 0o600 },
      );
    await save([row]);
    const complete = await readHealth(store, 900000, () => "dead");
    expect(complete.queue).toEqual([
      {
        id: "B:overflow",
        task: "CP-06",
        lane: "B",
        state: "config",
        since: 0,
        lastProgressAt: null,
      },
    ]);
    expect(complete.availableSignals).toEqual(["queue", "operations"]);
    expect(complete.pendingOperations).toEqual([
      {
        id: "00000000-0000-4000-8000-000000000001",
        kind: "stop",
        state: "queued",
        requestedAt: 0,
      },
    ]);
    await save([
      row,
      { ...row, key: "B:unknown", reason: "FUTURE_UNKNOWN_REASON" },
    ]);
    const partial = await readHealth(store, 900000, () => "dead");
    expect(partial.queue).toEqual(complete.queue);
    expect(partial.availableSignals).not.toContain("queue");
    expect(partial.availableSignals).toContain("operations");
    await save(
      Array.from({ length: 65 }, (_, index) => ({
        ...row,
        key: `B:overflow-${index}`,
      })),
    );
    const bounded = await readHealth(store, 900000, () => "dead");
    expect(bounded.queue).toHaveLength(64);
    expect(bounded.queue.every((entry) => entry.state === "config")).toBe(true);
    expect(bounded.availableSignals).not.toContain("queue");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("reports paused retained process groups and identity-free unverified cleanup as orphan risks", async () => {
  const store = await mkdtemp(join(tmpdir(), "watchdog-retained-child-"));
  try {
    await mkdir(store, { recursive: true, mode: 0o700 });
    const now = 900000;
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: 500,
        checkedAt: new Date(now).toISOString(),
        records: {
          group: { lane: "B", status: "paused", pid: 501, processGroupId: 502 },
          leader: { lane: "C", status: "paused", pid: 503 },
          unknown: { lane: "D", status: "paused", cleanupUnverified: true },
          unverifiedDead: {
            lane: "E",
            status: "paused",
            pid: 504,
            cleanupUnverified: true,
          },
          normal: { lane: "F", status: "running", pid: 505 },
        },
      }),
      { mode: 0o600 },
    );
    const observed: Array<number | null> = [];
    const input = await readHealth(store, now, (pid) => {
      observed.push(pid);
      return pid === -502 || pid === 500 || pid === 505 ? "alive" : "dead";
    });
    expect(observed).toContain(-502);
    expect(observed).not.toContain(501);
    // Running (non-retained) children sort first so a 64-entry cap never drops them.
    expect(input.children).toEqual([
      { pid: 505, alive: "alive" },
      { pid: null, alive: "unknown", retained: true },
      { pid: 504, alive: "unknown", retained: true },
      { pid: 501, alive: "alive", retained: true },
      { pid: 503, alive: "dead", retained: true },
    ]);
    expect(input.childrenTruncated).toBeUndefined();
    const result = evaluateWatchdog(input, null, {
      ...settings,
      startupGraceMs: 0,
    });
    expect(result.codes).toContain("orphan-or-unknown-child");
    expect(result.codes).not.toContain("input-unavailable");
    const healthy = evaluateWatchdog(
      { ...input, children: [{ pid: 505, alive: "alive" }] },
      null,
      { ...settings, startupGraceMs: 0 },
    );
    expect(healthy.codes).not.toContain("orphan-or-unknown-child");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("orders unverified children before plain retained ones and signals truncation past 64", async () => {
  const store = await mkdtemp(join(tmpdir(), "watchdog-children-cap-"));
  try {
    await mkdir(store, { recursive: true, mode: 0o700 });
    const now = 900000;
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    const records: Record<string, unknown> = {};
    for (let i = 0; i < 70; i++)
      records[`retained-${i}`] = {
        lane: "B",
        status: "paused",
        pid: 1000 + i,
      };
    records.unverified = {
      lane: "C",
      status: "paused",
      pid: 2000,
      cleanupUnverified: true,
    };
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: 500,
        checkedAt: new Date(now).toISOString(),
        records,
      }),
      { mode: 0o600 },
    );
    const input = await readHealth(store, now, () => "dead");
    expect(input.children).toHaveLength(64);
    expect(input.children[0]?.pid).toBe(2000);
    expect(input.childrenTruncated).toBe(true);
    const result = evaluateWatchdog(input, null, {
      ...settings,
      startupGraceMs: 0,
      recoveryEnabled: true,
    });
    expect(result.codes).toContain("orphan-or-unknown-child");
    expect(result.recovery).not.toBe("request-restart");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("reports a supervisor whose pid cannot be probed (EPERM) as unknown, raising supervisor-unknown", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-eperm-health-"));
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  });
  try {
    const now = Date.now();
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: process.pid,
        running: true,
        checkedAt: new Date(now).toISOString(),
        held: [],
        notices: {},
        records: {},
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    const input = await readHealth(store, now);
    expect(input.supervisor.alive).toBe("unknown");
    const first = evaluateWatchdog(input, null, settings);
    const later = evaluateWatchdog(
      { ...input, now: now + 3600000 },
      first.state,
      settings,
    );
    expect(later.observations.map((o) => o.code)).toContain(
      "supervisor-unknown",
    );
  } finally {
    kill.mockRestore();
    await rm(store, { recursive: true, force: true });
  }
});

it("treats every lane as held while pause --all holds the instance", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-instance-hold-"));
  try {
    const now = 900000;
    await writeFile(
      join(store, "state.json"),
      JSON.stringify({
        pid: process.pid,
        running: true,
        checkedAt: new Date(now).toISOString(),
        held: [],
        instanceHeld: true,
        scheduling: { maxParallel: 2 },
        attention: {
          backlog: 1,
          planningSince: 0,
          oldestReadyAt: 0,
          oldestUnhandledAt: 0,
        },
        queue: {
          version: 1,
          queue: [
            {
              key: "builder:CP-101",
              lane: "builder",
              taskId: "CP-101",
              status: "eligible",
              reason: "ELIGIBLE",
              components: { enqueue: 0 },
            },
          ],
        },
        records: {},
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    const input = await readHealth(store, now);
    expect(input.queue.map((q) => q.state)).toEqual(["hold", "hold", "hold"]);
    expect(input.lanePauses).toContainEqual({
      lane: "builder",
      reason: "operator",
    });
    const result = evaluateWatchdog(input, null, {
      ...settings,
      startupGraceMs: 0,
    });
    expect(result.codes).toEqual([]);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("does not queue another nudge while its last one is still pending", async () => {
  const { deliverNotice } = await import("./runner.ts");
  const { readdir } = await import("node:fs/promises");
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-pending-"));
  try {
    for (const [name, value] of [
      ["desired.json", { desiredRunning: true }],
      ["state.json", { running: true, generation: "g", commands: [] }],
    ] as const)
      await writeFile(join(store, name), JSON.stringify(value), {
        mode: 0o600,
      });
    const notice = { key: "k", codes: ["eligible-stalled"], nudge: ["new"] };
    const id = await deliverNotice(store, notice);
    expect(await deliverNotice(store, notice)).toBe(id);
    const commands = join(store, "commands");
    const files = await readdir(commands);
    expect(files).toHaveLength(1);
    await rm(join(commands, String(files[0])));
    await deliverNotice(store, notice);
    expect(await readdir(commands)).toHaveLength(1);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("names each nudged problem with its task and agent, in the same words every time", async () => {
  const { deliverNotice, nudgeText } = await import("./runner.ts");
  const { readdir } = await import("node:fs/promises");
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-text-"));
  const put = (name: string, value: unknown) =>
    writeFile(join(store, name), JSON.stringify(value), { mode: 0o600 });
  const row = (lane: string, taskId: string) => ({
    key: `${lane}:${taskId}`,
    lane,
    taskId,
    status: "eligible",
    reason: "ELIGIBLE",
    components: { enqueue: 0 },
  });
  const texts = async () => {
    const commands = join(store, "commands");
    const values = await Promise.all(
      (await readdir(commands)).map(async (file) =>
        JSON.parse(await readFile(join(commands, file), "utf8")),
      ),
    );
    return values.map((value) => String(value.text));
  };
  const check = async (queue: unknown[], ready: object = {}) => {
    await put("state.json", {
      pid: process.pid,
      running: true,
      generation: "g",
      checkedAt: new Date(900000).toISOString(),
      held: [],
      records: {},
      scheduling: { maxParallel: 4 },
      queue: { version: 1, queue },
      attention: {
        oldestUnhandledAt: null,
        planningSince: null,
        backlog: 0,
        oldestReadyAt: null,
        ...ready,
      },
    });
    const { notice } = evaluateWatchdog(
      await readHealth(store, 900000, () => "alive"),
      null,
      { ...settings, startupGraceMs: 0 },
    );
    if (!notice) throw Error("expected a notice");
    return await deliverNotice(store, notice);
  };
  try {
    await put("desired.json", { desiredRunning: true });
    await put("config.json", {
      lanes: { coordinator: { enabled: true } },
      reviewers: ["checker"],
    });
    const ready = { oldestReadyAt: 0, oldestReadyTask: "CP-3" };
    const rows = [row("builder", "CP-1"), row("checker", "CP-2")];
    const first = await check(rows, ready);
    const [text = ""] = await texts();
    expect(text).toContain("Task CP-1 for agent builder could start");
    expect(text).toContain("review of task CP-2 by agent checker is due");
    expect(text).toContain("Task CP-3 was reported ready and waits for you");
    expect(text).not.toContain("watchdog status");
    // The order in which problems are found does not matter.
    expect(await check([...rows].reverse(), ready)).toBe(first);
    // Another problem is not hidden behind the note that already waits.
    await check([row("builder", "CP-9")]);
    expect((await texts()).filter((t) => t.includes("CP-9"))).toHaveLength(1);
    expect(await texts()).toHaveLength(2);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
  // Bounded, and nothing but valid ids is ever repeated.
  const many = Array.from({ length: 64 }, (_, i) => ({
    code: "eligible-stalled",
    lane: `lane${"x".repeat(59)}`,
    task: `T-${i}${"x".repeat(90)}`,
  }));
  expect(nudgeText(many).length).toBeLessThan(2000);
  expect(nudgeText(many)).toContain("59 more stalled item(s)");
  expect(
    nudgeText([
      { code: "review-stalled", lane: "PRIVATE lane\n", task: "PRIVATE;task" },
    ]),
  ).not.toContain("PRIVATE");
});

it("says what `watchdog once` found, or why it did not check", async () => {
  const { watchdogMain } = await import("./runner.ts");
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-once-"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const once = async () => {
    log.mockClear();
    await watchdogMain(["once"], { control: store });
    return log.mock.calls.map(([line]) => String(line));
  };
  try {
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: true }),
      { mode: 0o600 },
    );
    expect(await once()).toEqual([
      expect.stringMatching(/still in startup grace.*again in 180 s/),
    ]);
    expect(await once()).toEqual([
      expect.stringMatching(
        /did not check: the last check was \d+ s ago and the next is due in \d+ s/,
      ),
    ]);
    // Past the grace, with nothing published by a supervisor.
    const earlier = Date.now() - 600_000;
    await writeFile(
      join(store, "watchdog/latest.json"),
      JSON.stringify({
        state: {
          version: 1,
          startedAt: earlier,
          lastCheckAt: earlier,
          nextCheckAt: earlier + 180000,
          lastNoticeAt: null,
          lastNoticeKey: null,
          restartAttempts: 0,
          lastRecoveryAt: null,
        },
      }),
      { mode: 0o600 },
    );
    expect(await once()).toEqual([
      expect.stringContaining("Watchdog check: supervisor-unknown."),
    ]);
    await rm(join(store, "watchdog/latest.json"));
    await writeFile(
      join(store, "desired.json"),
      JSON.stringify({ desiredRunning: false }),
      { mode: 0o600 },
    );
    expect(await once()).toEqual([
      expect.stringContaining("not meant to be running (intentional-stop)"),
    ]);
  } finally {
    log.mockRestore();
    await rm(store, { recursive: true, force: true });
  }
});

it("runs the coordinator once for a fault that stays 6 hours, and never for one only the operator can fix", async () => {
  const { deliverNotice } = await import("./runner.ts");
  const { readdir } = await import("node:fs/promises");
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-6h-"));
  const iso = (at: number) => new Date(at).toISOString();
  const put = (name: string, value: unknown) =>
    writeFile(join(store, name), JSON.stringify(value), { mode: 0o600 });
  let now = 86_400_000;
  const began = now;
  const paused = (lane: string) => ({
    lane,
    status: "paused",
    pauseKind: "failure",
    startedAt: iso(began - 60000),
    finishedAt: iso(began),
  });
  const row = (task: string) => ({
    key: `builder:${task}`,
    lane: "builder",
    taskId: task,
    status: "eligible",
    reason: "ELIGIBLE",
    components: { enqueue: began },
  });
  const nudges: number[] = [];
  const consumed: Array<Record<string, string>> = [];
  /** One supervisor scan and one watchdog check, every 3 minutes. */
  const hours = async (
    count: number,
    records: Record<string, unknown>,
    queue: unknown[],
    outcome = "applied",
  ) => {
    for (const end = now + count * 3_600_000; now < end; now += 180000) {
      const commands = join(store, "commands");
      for (const file of await readdir(commands).catch(() => [])) {
        nudges.push(now);
        consumed.push({ id: file.slice(0, -5), action: "nudge", outcome });
        await rm(join(commands, file));
      }
      await put("state.json", {
        pid: process.pid,
        running: true,
        generation: "g",
        checkedAt: iso(now),
        held: [],
        commands: consumed.map((entry) => `${entry.id}.json`),
        controlLog: consumed,
        scheduling: { maxParallel: 2 },
        records,
        queue: { version: 1, queue },
        attention: {
          oldestUnhandledAt: null,
          planningSince: null,
          backlog: 0,
          oldestReadyAt: null,
        },
      });
      await checkWatchdog({
        directory: join(store, "watchdog"),
        settings,
        readInput: () => readHealth(store, now, () => "alive"),
        notify: (notice) => deliverNotice(store, notice),
        requestRecovery: async () => {},
        signal: new AbortController().signal,
        clock: { now: () => now, sleep: async () => {} },
      });
    }
  };
  try {
    await put("desired.json", { desiredRunning: true });
    await put("config.json", { lanes: { coordinator: { enabled: true } } });
    await hours(2, { b: paused("builder") }, []);
    expect(nudges).toEqual([]);
    const latest = JSON.parse(
      await readFile(join(store, "watchdog/latest.json"), "utf8"),
    );
    expect(latest.codes).toEqual(["pause-failure"]);
    expect(
      JSON.parse(await readFile(join(store, "watchdog/notice.json"), "utf8"))
        .codes,
    ).toEqual(["pause-failure"]);
    // Work that could start but does not: one nudge, then silence.
    await hours(6, { b: paused("other") }, [row("CP-1")]);
    expect(nudges).toHaveLength(1);
    // A second lane failing is the operator's; a second stalled task is not.
    await hours(1, { b: paused("other"), c: paused("third") }, [row("CP-1")]);
    expect(nudges).toHaveLength(1);
    // Turned down by the supervisor, so sent again, until it is applied.
    await hours(0.5, {}, [row("CP-1"), row("CP-2")], "stale");
    const turnedDown = nudges.length;
    expect(turnedDown).toBeGreaterThan(1);
    await hours(1, {}, [row("CP-1"), row("CP-2")]);
    expect(nudges.length - turnedDown).toBeLessThanOrEqual(1);
    // The paused coordinator is not nudged; it is once it can run again.
    const before = nudges.length;
    const queue = [row("CP-1"), row("CP-2"), row("CP-3")];
    await hours(1, { a: paused("coordinator") }, queue);
    expect(nudges).toHaveLength(before);
    await hours(1, {}, queue);
    expect(nudges).toHaveLength(before + 1);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
}, 90000);

it("reads the coordinator's own time budget and whether a nudge can reach it", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-watchdog-budget-"));
  const put = (name: string, value: unknown) =>
    writeFile(join(store, name), JSON.stringify(value), { mode: 0o600 });
  const coordinator = async (lane: unknown, state: object = {}) => {
    await put("config.json", {
      maxRunMinutes: 45,
      lanes: { coordinator: lane },
    });
    await put("state.json", { held: [], records: {}, ...state });
    return (await readHealth(store, 900000)).coordinator;
  };
  try {
    expect(await coordinator({ enabled: true })).toMatchObject({
      maxRunMs: 2_700_000,
      blocked: false,
    });
    expect(
      await coordinator({ enabled: true, maxRunMinutes: 20 }),
    ).toMatchObject({ maxRunMs: 1_200_000 });
    expect(await coordinator({ enabled: false })).toMatchObject({
      blocked: true,
    });
    for (const state of [
      { held: ["coordinator"] },
      { instanceHeld: true },
      { records: { c: { lane: "coordinator", status: "paused" } } },
    ])
      expect(await coordinator({ enabled: true }, state)).toMatchObject({
        blocked: true,
      });
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});
