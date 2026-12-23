import { expect, it } from "vitest";
import type { ScheduleReason } from "./fair-scheduler.ts";
import {
  loadedScheduling,
  schedulingReason,
  taskAllowed,
} from "./scheduling.ts";
import type { Config, State } from "./supervisor.ts";

const cfg: Config = {
  version: 1,
  root: "/synthetic",
  binary: "/synthetic/codex",
  allowedTasks: ["P0-20"],
  maxParallel: 4,
  intervalSeconds: 10,
  maxRunMinutes: 25,
  maxRunsPerHour: 20,
  confirmedStoppedAt: "2026-11-08T00:00:00Z",
  lanes: { F: { enabled: true } },
};
const now = Date.parse("2026-11-08T02:00:00Z");
const state = (): State => ({
  version: 1,
  running: true,
  checkedAt: new Date(now).toISOString(),
  pid: 1,
  draining: false,
  held: [],
  commands: [],
  records: {},
  notices: {},
  scheduling: loadedScheduling(cfg),
});
const task = { id: "P0-20", owner: "F", state: "assigned" };
it("distinguishes assignment from queue/capacity/explicit holds or dependency blocks", () => {
  const s = state();
  expect(schedulingReason(task, s, cfg, now).code).toBe("queued");
  s.held = ["F"];
  expect(schedulingReason(task, s, cfg, now).code).toBe("paused");
  s.held = [];
  expect(
    schedulingReason({ ...task, state: "blocked" }, s, cfg, now).code,
  ).toBe("dependency-blocked");
  for (const [i, lane] of ["coordinator", "B", "D", "E"].entries())
    s.records[String(i)] = {
      key: String(i),
      lane: lane as "coordinator",
      task: null,
      cwd: "/synthetic",
      status: "running",
      reason: "",
      seen: [],
      runs: [],
      noProgress: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
  expect(schedulingReason(task, s, cfg, now).code).toBe("waiting-capacity");
  expect(schedulingReason(task, s, cfg, now + 60000).code).toBe("unknown");
});
it("never treats on-disk config as loaded or PID as productive work", () => {
  const s = state();
  delete s.scheduling;
  expect(schedulingReason(task, s, cfg, now).code).toBe("unknown");
  s.scheduling = loadedScheduling({ ...cfg, allowedTasks: [] });
  expect(schedulingReason(task, s, cfg, now).code).toBe("reload-required");
  expect(
    schedulingReason(task, s, { ...cfg, allowedTasks: [] }, now).code,
  ).toBe("unsupported");
  s.scheduling = loadedScheduling({ ...cfg, lanes: { F: { enabled: false } } });
  expect(schedulingReason(task, s, cfg, now).code).toBe("reload-required");
  s.scheduling = loadedScheduling(cfg);
  s.records.f = {
    key: "f",
    lane: "F",
    task: "P0-20",
    cwd: "/synthetic",
    status: "running",
    reason: "",
    seen: [],
    runs: [],
    noProgress: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  const r = schedulingReason(task, s, cfg, now);
  expect(r.code).toBe("scheduled");
  expect(r.label).toContain("productive work is not inferred");
});

it("canonicalizes equivalent config order and distinguishes submitted work from unscheduled execution", () => {
  const a = { ...cfg, allowedTasks: ["P0-20", "P1-01"] };
  const b = { ...cfg, allowedTasks: ["P1-01", "P0-20"] };
  expect(loadedScheduling(a).fingerprint).toBe(loadedScheduling(b).fingerprint);
  expect(
    schedulingReason({ ...task, state: "review" }, state(), cfg, now).code,
  ).toBe("coordinator-disposition");
  const s = state();
  s.queue = {
    version: 1,
    evaluatedAt: now,
    selected: [],
    queue: [
      {
        key: "F:task",
        lane: "F",
        taskId: "P0-20",
        status: "blocked",
        reason: "RATE_LIMITED",
        position: null,
        dependencyIds: [],
        components: {
          priority: 2,
          aging: 0,
          unblocks: 0,
          review: false,
          enqueue: now,
        },
      },
    ],
  };
  expect(schedulingReason(task, s, cfg, now).code).toBe("rate-limited");
  s.running = false;
  expect(schedulingReason(task, s, cfg, now).code).toBe("draining");
});
it("uses the loaded interval for scheduling observation freshness", () => {
  const s = state();
  s.scheduling = loadedScheduling({ ...cfg, intervalSeconds: 60 });
  expect(schedulingReason(task, s, cfg, now + 50000).code).toBe("queued");
});

it("never calls a blocked task queued", () => {
  const observed = (reason: ScheduleReason) => {
    const s = state();
    s.queue = {
      version: 1,
      evaluatedAt: now,
      selected: [],
      queue: [
        {
          key: "F:P0-20",
          lane: "F",
          taskId: "P0-20",
          status: "blocked",
          reason,
          position: null,
          components: {
            priority: 2,
            aging: 0,
            unblocks: 0,
            review: false,
            enqueue: 0,
          },
          dependencyIds: [],
        },
      ],
    };
    return schedulingReason(task, s, cfg, now);
  };
  for (const reason of [
    "PATH_OVERLAP",
    "INVALID_SCHEDULING_METADATA",
    "INVALID_TASK_STATUS",
    "FAILURE_PAUSED",
    "TASK_MISSING",
    "LANE_HELD",
  ] as const) {
    const { code, label } = observed(reason);
    expect(code).toBe(reason.toLowerCase().replaceAll("_", "-"));
    expect(label).not.toContain("Queued");
  }
  expect(observed("SELECTED").code).toBe("queued");
  // state.json written by another release.
  expect(observed("toString" as ScheduleReason).code).toBe("queued");
});

it("claims acceptance only when one is recorded", () => {
  const code = (taskState: string, accepted?: object) =>
    schedulingReason(
      { ...task, state: taskState, live: accepted ? { accepted } : null },
      state(),
      cfg,
      now,
    ).code;
  expect(code("completed", { commit: "a" })).toBe("accepted");
  expect(code("completed")).toBe("finished");
  expect(code("cancelled")).toBe("cancelled");
});
it("knows a task is excluded only when no allowlist names it", () => {
  const s = state();
  expect(taskAllowed("P0-20", s, cfg)).toBe(true);
  expect(taskAllowed("P9", s, cfg)).toBe(false);
  // On disk but not loaded yet: a reload is due, not a missing permission.
  expect(taskAllowed("P9", s, { ...cfg, allowedTasks: ["P9"] })).toBe(true);
  expect(taskAllowed("P9", null, null)).toBeNull();
  // What a stopped supervisor had loaded no longer counts.
  s.running = false;
  expect(taskAllowed("P0-20", s, { ...cfg, allowedTasks: [] })).toBe(false);
});

it("tells a checkpoint from a reported block", () => {
  const code = (checkpointed: boolean) =>
    schedulingReason(
      { ...task, state: "blocked", live: { status: { checkpointed } } },
      state(),
      cfg,
      now,
    ).code;
  expect(code(true)).toBe("checkpointed");
  expect(code(false)).toBe("dependency-blocked");
});
it("does not call a coordinator-owned task queued, because no run is ever scheduled for it", () => {
  const roles = { ...cfg, coordinator: "lead" };
  const code = (owner: string, status = "assigned") =>
    schedulingReason({ ...task, owner, state: status }, state(), roles, now)
      .code;
  expect(code("lead")).toBe("coordinator-owned");
  expect(code("lead", "working")).toBe("coordinator-owned");
  expect(code("lead", "review")).toBe("coordinator-disposition");
  expect(code("F")).not.toBe("coordinator-owned");
});

it("says what stopped the task's agent, whether or not the supervisor runs", () => {
  const live = {
    assignment: { id: "assignment-2" },
    status: null,
  };
  const paused = (pauseKind: string, key = "F:P0-20:assignment-2") => ({
    r: {
      ...{ key, lane: "F", task: "P0-20", cwd: "/synthetic", pauseKind },
      ...{ status: "paused", reason: "", seen: [], runs: [], noProgress: 0 },
    },
  });
  const at = (extra: object, of: object = {}) =>
    schedulingReason(
      { ...task, live, ...of } as typeof task,
      { ...state(), ...extra } as unknown as State,
      cfg,
      now,
    );
  for (const running of [true, false]) {
    expect(at({ running, records: paused("decision") })).toMatchObject({
      code: "agent-decision",
      label: "F stopped and waits for your decision",
    });
    expect(at({ running, records: paused("failure") })).toMatchObject({
      code: "agent-failed",
      label: "F stopped after a failure. It starts again after a retry",
    });
    const [[key, failed]] = Object.entries(paused("failure")) as [
      [string, object],
    ];
    const ended = (cancelledRun: string) =>
      at({
        running,
        records: { [key]: { ...failed, runId: "r2", cancelledRun } },
      });
    expect(ended("r2")).toMatchObject({
      code: "agent-cancelled",
      label: "The run of F was cancelled. It starts again after a retry",
    });
    // An earlier run was cancelled; the last one failed by itself.
    expect(ended("r1").code).toBe("agent-failed");
    expect(at({ running, records: paused("no-progress") }).code).toBe(
      "agent-no-progress",
    );
    expect(at({ running, records: paused("operator") }).code).toBe("paused");
    expect(at({ running, held: ["F"] })).toMatchObject({
      code: "paused",
      label: "F is on hold; it starts nothing until the hold is lifted",
    });
    expect(at({ running, instanceHeld: true })).toMatchObject({
      code: "paused",
      label: "All agents are on hold; nothing starts until the hold is lifted",
    });
  }
  // A pause of an earlier assignment of the task stops nothing.
  expect(at({ records: paused("failure", "F:P0-20:assignment-1") }).code).toBe(
    "queued",
  );
  expect(at({ running: false })).toMatchObject({
    label: "The supervisor is not running, so no agent works on this",
  });
  // The submission waits for the coordinator, whatever the agent does.
  expect(at({ records: paused("failure") }, { state: "review" })).toMatchObject(
    {
      code: "coordinator-disposition",
      label: "Submitted. coordinator must now check it, merge it and accept it",
    },
  );
});
