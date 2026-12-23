import { describe, expect, it } from "vitest";
import type {
  WatchdogInput,
  WatchdogSettings,
  WatchdogState,
} from "./policy.ts";
import { evaluateWatchdog, faultCodes, recordNudge } from "./policy.ts";

const settings: WatchdogSettings = {
  version: 1,
  intervalMs: 180000,
  startupGraceMs: 180000,
  stallMs: 360000,
  cooldownMs: 540000,
  backoffMs: 180000,
  maxBackoffMs: 720000,
};
function fixture(now = 900000): WatchdogInput {
  return {
    version: 1,
    now,
    desiredRunning: true,
    supervisor: { pid: 123, alive: "alive", heartbeatAt: now, draining: false },
    children: [],
    config: { loaded: "fixture-v1", disk: "fixture-v1" },
    queue: [],
    coordinator: { turnStartedAt: null, oldestUnhandledAt: null },
    availableCapacity: null,
  };
}
function prior(): WatchdogState {
  return {
    version: 1,
    startedAt: 0,
    lastCheckAt: 720000,
    nextCheckAt: 900000,
    lastNoticeAt: null,
    lastNoticeKey: null,
    restartAttempts: 0,
    lastRecoveryAt: null,
  };
}
const codes = (input: WatchdogInput) =>
  evaluateWatchdog(input, prior(), settings).observations.map((o) => o.code);
describe("watchdog independent expectations", () => {
  it("keeps healthy snapshots quiet and sets the exact180s next check", () => {
    const result = evaluateWatchdog(fixture(), prior(), settings);
    expect(result).toMatchObject({
      observations: [],
      notice: null,
      recovery: "none",
      state: { lastCheckAt: 900000, nextCheckAt: 1080000 },
    });
    expect(prior().lastCheckAt).toBe(720000);
  });
  it("observes grace then live-stale at the exact stall boundary without restart", () => {
    const input = fixture();
    input.supervisor.heartbeatAt = 540000;
    expect(
      evaluateWatchdog(input, null, { ...settings, recoveryEnabled: true })
        .observations,
    ).toEqual([]);
    expect(codes(input)).toEqual(["supervisor-stale"]);
    expect(
      evaluateWatchdog(input, prior(), { ...settings, recoveryEnabled: true })
        .recovery,
    ).toBe("escalate");
    input.supervisor.heartbeatAt = 540001;
    expect(codes(input)).toEqual([]);
  });
  it.each([
    "dependency",
    "phase",
    "capacity",
    "rate",
    "hold",
    "config",
    "paused",
  ] as const)("preserves %s wait without a stall notice", (state) => {
    const input = fixture();
    input.queue = [
      { id: "job", lane: "B", state, since: 0, lastProgressAt: 0 },
    ];
    expect(evaluateWatchdog(input, prior(), settings)).toMatchObject({
      observations: [{ code: `wait-${state}`, subject: "job", since: 0 }],
      notice: null,
      recovery: "none",
    });
  });
  it("ages newly queued work from when it was queued, not from an old run", () => {
    const input = fixture();
    input.availableCapacity = 1;
    input.queue = [
      {
        id: "job",
        lane: "B",
        state: "eligible",
        since: 899000,
        lastProgressAt: 0,
      },
    ];
    expect(codes(input)).toEqual([]);
  });
  it("does not infer progress or capacity from live processes", () => {
    const input = fixture();
    input.children = [{ pid: 432, alive: "alive" }];
    input.queue = [
      { id: "job", lane: "B", state: "eligible", since: 0, lastProgressAt: 0 },
    ];
    expect(codes(input)).toEqual([]);
    input.availableCapacity = 0;
    expect(codes(input)).toEqual([]);
    input.availableCapacity = 1;
    expect(codes(input)).toEqual(["eligible-stalled"]);
    const queued = input.queue[0];
    if (!queued) throw new Error("Missing fixture");
    queued.lastProgressAt = 890000;
    expect(codes(input)).toEqual([]);
  });
  it("coalesces review, steering, turn and operation warnings without exposing subjects in notices", () => {
    const input = fixture();
    input.queue = [
      {
        id: "review-1",
        lane: "reviewer",
        state: "review",
        since: 0,
        lastProgressAt: null,
      },
    ];
    input.coordinator = { turnStartedAt: 0, oldestUnhandledAt: 0 };
    input.pendingOperations = [
      { id: "rollout-1", kind: "rollout", requestedAt: 0, state: "blocked" },
    ];
    expect(evaluateWatchdog(input, prior(), settings).notice?.codes).toEqual([
      "coordinator-long-turn",
      "operation-stalled",
      "review-stalled",
      "steering-stalled",
    ]);
  });
  it("dedupes every tick through cooldown, including changed failure sets", () => {
    const input = fixture();
    input.supervisor.alive = "dead";
    const first = evaluateWatchdog(input, prior(), settings);
    input.now += 180000;
    expect(evaluateWatchdog(input, first.state, settings).notice).toBeNull();
    input.config.disk = "new-config";
    expect(evaluateWatchdog(input, first.state, settings).notice).toBeNull();
    input.now = 1440000;
    expect(
      evaluateWatchdog(input, first.state, settings).notice?.codes,
    ).toEqual(["config-mismatch", "supervisor-dead"]);
  });
  it.each(["alive", "unknown"] as const)(
    "never restarts a dead supervisor with %s children",
    (alive) => {
      const input = fixture();
      input.supervisor.alive = "dead";
      input.children = [{ pid: 432, alive }];
      expect(
        evaluateWatchdog(input, prior(), {
          ...settings,
          recoveryEnabled: true,
        }),
      ).toMatchObject({
        recovery: "escalate",
        observations: [
          { code: "supervisor-dead" },
          { code: "orphan-or-unknown-child" },
        ],
      });
    },
  );
  it("requires opt-in and known consistent config; caps exponential backoff", () => {
    const input = fixture();
    input.supervisor.alive = "dead";
    expect(evaluateWatchdog(input, prior(), settings).recovery).toBe(
      "escalate",
    );
    const enabled = { ...settings, recoveryEnabled: true };
    const first = evaluateWatchdog(input, prior(), enabled);
    expect(first.recovery).toBe("request-restart");
    input.now = 1259999;
    expect(evaluateWatchdog(input, first.state, enabled).recovery).toBe(
      "escalate",
    );
    input.now = 1260000;
    const second = evaluateWatchdog(input, first.state, enabled);
    expect(second.recovery).toBe("request-restart");
    expect(second.state.restartAttempts).toBe(2);
    const capped = { ...second.state, restartAttempts: 50 };
    input.now = 1979999;
    expect(evaluateWatchdog(input, capped, enabled).recovery).toBe("escalate");
    input.now = 1980000;
    expect(evaluateWatchdog(input, capped, enabled).recovery).toBe(
      "request-restart",
    );
    input.config.disk = null;
    expect(evaluateWatchdog(input, second.state, enabled).recovery).toBe(
      "escalate",
    );
    input.config.disk = "mismatch";
    expect(evaluateWatchdog(input, second.state, enabled).recovery).toBe(
      "escalate",
    );
  });
  it.each([false, null] as const)(
    "keeps desiredRunning=%s stopped",
    (desiredRunning) => {
      const input = fixture();
      input.desiredRunning = desiredRunning;
      input.supervisor.alive = "dead";
      expect(
        evaluateWatchdog(input, prior(), {
          ...settings,
          recoveryEnabled: true,
        }),
      ).toMatchObject({ notice: null, recovery: "none" });
    },
  );
  it("respects drain, operator pauses and queued stop operations", () => {
    const input = fixture();
    input.supervisor.alive = "dead";
    input.supervisor.draining = true;
    const enabled = { ...settings, recoveryEnabled: true };
    expect(evaluateWatchdog(input, prior(), enabled).recovery).toBe("none");
    input.supervisor.draining = false;
    input.lanePauses = [{ lane: "coordinator", reason: "operator" }];
    expect(evaluateWatchdog(input, prior(), enabled).recovery).toBe("escalate");
    input.lanePauses = [];
    input.pendingOperations = [
      { id: "stop-1", kind: "stop", requestedAt: input.now, state: "queued" },
    ];
    expect(evaluateWatchdog(input, prior(), enabled).recovery).toBe("escalate");
  });
  it("keeps unknown identities and timestamps explicit", () => {
    const input = fixture();
    input.supervisor.alive = "unknown";
    expect(codes(input)).toEqual(["supervisor-unknown"]);
    input.supervisor.alive = "alive";
    input.supervisor.pid = null;
    expect(codes(input)).toEqual(["supervisor-unknown"]);
    input.supervisor.pid = 123;
    input.supervisor.heartbeatAt = null;
    expect(codes(input)).toEqual(["heartbeat-unknown"]);
  });
  it("bounds observations to64 and rejects invalid times, metadata and oversized arrays with a fixed error", () => {
    const input = fixture();
    input.queue = Array.from({ length: 64 }, (_, i) => ({
      id: `job-${i}`,
      lane: "B",
      state: "review",
      since: 0,
      lastProgressAt: null,
    }));
    input.coordinator.oldestUnhandledAt = 0;
    expect(
      evaluateWatchdog(input, prior(), settings).observations,
    ).toHaveLength(64);
    input.queue.push({
      id: "overflow",
      lane: "B",
      state: "review",
      since: 0,
      lastProgressAt: null,
    });
    expect(() => codes(input)).toThrow("Invalid watchdog input");
    for (const now of [-1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => codes({ ...fixture(), now })).toThrow(
        "Invalid watchdog input",
      );
    expect(() =>
      evaluateWatchdog(fixture(), prior(), { ...settings, cooldownMs: -1 }),
    ).toThrow("Invalid watchdog input");
    // A clock step backwards clamps remembered timestamps instead of failing.
    const stepped = evaluateWatchdog(
      fixture(),
      { ...prior(), lastCheckAt: 999999, lastNoticeAt: 999999 },
      settings,
    );
    expect(stepped.state.lastCheckAt).toBe(900000);
    expect(stepped.state.lastNoticeAt).toBe(900000);
    expect(() =>
      codes({
        ...fixture(),
        config: { loaded: "sensitive raw text", disk: null },
      }),
    ).toThrow("Invalid watchdog input");
  });
  it("keeps every later actionable code when64 dependency details saturate output", () => {
    const input = fixture();
    input.queue = Array.from({ length: 64 }, (_, i) => ({
      id: `wait-${i}`,
      lane: "B",
      state: "dependency",
      since: 0,
      lastProgressAt: null,
    }));
    input.coordinator = { oldestUnhandledAt: 0, turnStartedAt: 0 };
    input.lanePauses = [
      { lane: "C", reason: "failure" },
      { lane: "E", reason: "unknown" },
    ];
    input.pendingOperations = [
      { id: "rollout-1", kind: "rollout", state: "blocked", requestedAt: 0 },
    ];
    const result = evaluateWatchdog(input, prior(), settings);
    expect(result.observations).toHaveLength(64);
    expect(result.observations.every((o) => o.code === "wait-dependency")).toBe(
      true,
    );
    expect(result.recovery).toBe("escalate");
    expect(result.notice?.codes).toEqual([
      "coordinator-long-turn",
      "operation-stalled",
      "pause-failure",
      "pause-unknown",
      "steering-stalled",
    ]);
    const unsaturated = evaluateWatchdog(
      { ...input, queue: [] },
      prior(),
      settings,
    );
    expect(result.notice).toEqual(unsaturated.notice);
    expect(
      evaluateWatchdog(
        { ...input, now: input.now + 180000 },
        recordNudge(
          result.state,
          result.notice?.nudge ?? [],
          "00000000-0000-4000-8000-000000000001",
          input.now,
        ),
        settings,
      ).notice,
    ).toBeNull();
  });
  it.each(["steering", "turn", "pause", "operation"])(
    "surfaces %s alone despite64 benign waits",
    (fault) => {
      const input = fixture();
      input.queue = Array.from({ length: 64 }, (_, i) => ({
        id: `wait-${i}`,
        lane: "B",
        state: "dependency",
        since: 0,
        lastProgressAt: null,
      }));
      const expected = {
        steering: "steering-stalled",
        turn: "coordinator-long-turn",
        pause: "pause-failure",
        operation: "operation-stalled",
      };
      if (fault === "steering") input.coordinator.oldestUnhandledAt = 0;
      if (fault === "turn") input.coordinator.turnStartedAt = 0;
      if (fault === "pause")
        input.lanePauses = [{ lane: "coordinator", reason: "failure" }];
      if (fault === "operation")
        input.pendingOperations = [
          { id: "restart-1", kind: "restart", state: "queued", requestedAt: 0 },
        ];
      expect(evaluateWatchdog(input, prior(), settings)).toMatchObject({
        recovery: "escalate",
        notice: { codes: [expected[fault as keyof typeof expected]] },
      });
    },
  );
});

describe("nudging once per problem", () => {
  const id = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  /** Runs checks 3 minutes apart; every offered nudge is delivered. */
  function watch() {
    let state = prior();
    let now = 7200000;
    let sent = 0;
    return {
      now: () => now,
      sent: () => sent,
      check: (
        change: (input: WatchdogInput) => void = () => {},
        delivered = true,
      ) => {
        const input = fixture(now);
        input.availableCapacity = 1;
        change(input);
        const result = evaluateWatchdog(input, state, settings);
        state = JSON.parse(JSON.stringify(result.state));
        const nudge = result.notice?.nudge;
        if (nudge && delivered)
          state = recordNudge(state, nudge, id(++sent), now);
        now += 180000;
        return nudge?.map((entry) => entry.split(":")[0]) ?? [];
      },
      restart: () => {
        state = { ...state, startedAt: now };
      },
    };
  }
  const stalled =
    (...jobs: Array<[string, number]>) =>
    (input: WatchdogInput) => {
      input.queue = jobs.map(([job, since]) => ({
        id: job,
        lane: "B",
        state: "eligible",
        since,
        lastProgressAt: null,
      }));
    };
  it.each([
    ["supervisor-dead", (i) => (i.supervisor.alive = "dead")],
    ["supervisor-stale", (i) => (i.supervisor.heartbeatAt = 0)],
    ["supervisor-unknown", (i) => (i.supervisor.alive = "unknown")],
    ["heartbeat-unknown", (i) => (i.supervisor.heartbeatAt = null)],
    ["config-mismatch", (i) => (i.config.disk = "other")],
    ["coordinator-long-turn", (i) => (i.coordinator.turnStartedAt = 0)],
    [
      "pause-failure",
      (i) => (i.lanePauses = [{ lane: "B", reason: "failure" }]),
    ],
    [
      "pause-unknown",
      (i) => (i.lanePauses = [{ lane: "B", reason: "unknown" }]),
    ],
    [
      "operation-stalled",
      (i) =>
        (i.pendingOperations = [
          { id: "r", kind: "rollout", state: "queued", requestedAt: 0 },
        ]),
    ],
    [
      "orphan-or-unknown-child",
      (i) => (i.children = [{ pid: 9, alive: "alive", retained: true }]),
    ],
  ] as Array<[string, (input: WatchdogInput) => unknown]>)(
    "reports %s without ever nudging the coordinator",
    (code, change) => {
      const result = evaluateWatchdog(
        (() => {
          const input = fixture();
          change(input);
          return input;
        })(),
        prior(),
        settings,
      );
      expect(result.notice).toEqual({ key: code, codes: [code] });
      expect(faultCodes.has(code)).toBe(true);
    },
  );
  it("nudges again for a second problem of the same kind, not when one ends", () => {
    const w = watch();
    expect(w.check(stalled(["a", 0]))).toEqual(["eligible-stalled"]);
    for (let i = 0; i < 5; i++) expect(w.check(stalled(["a", 0]))).toEqual([]);
    expect(w.check(stalled(["a", 0], ["b", 0]))).toEqual(["eligible-stalled"]);
    for (let i = 0; i < 5; i++) expect(w.check(stalled(["b", 0]))).toEqual([]);
    expect(w.sent()).toBe(2);
  });
  it("treats a problem that was solved and came back as new", () => {
    const w = watch();
    w.check(stalled(["a", 0]));
    for (let i = 0; i < 4; i++) w.check();
    expect(w.check(stalled(["a", w.now() - 360000]))).toHaveLength(1);
  });
  it("does not take a hidden or unreadable problem for a solved one", () => {
    const w = watch();
    w.check(stalled(["a", 0]));
    // Unreadable state, no free capacity, a restart's grace, a stopped project.
    const hidden: Array<(input: WatchdogInput) => void> = [
      (input) => {
        input.supervisor = {
          pid: null,
          alive: "unknown",
          heartbeatAt: null,
          draining: false,
        };
        input.availableCapacity = null;
        input.availableSignals = [];
      },
      (input) => {
        stalled(["a", 0])(input);
        input.availableCapacity = 0;
      },
      (input) => {
        input.desiredRunning = null;
      },
    ];
    for (const change of hidden) {
      w.check(change);
      w.check(change);
    }
    w.restart();
    for (let i = 0; i < 6; i++) expect(w.check(stalled(["a", 0]))).toEqual([]);
    expect(w.sent()).toBe(1);
  });
  it("keeps offering a nudge until one is delivered", () => {
    const w = watch();
    for (let i = 0; i < 3; i++)
      expect(w.check(stalled(["a", 0]), false)).toHaveLength(1);
    expect(w.check(stalled(["a", 0]))).toHaveLength(1);
    expect(w.check(stalled(["a", 0]))).toEqual([]);
  });
  it("offers the nudge again when the supervisor turned it down", () => {
    const w = watch();
    w.check(stalled(["a", 0]));
    const log = (input: WatchdogInput) => {
      stalled(["a", 0])(input);
      input.droppedNudges = [id(1)];
    };
    expect(w.check(log)).toHaveLength(1);
    for (let i = 0; i < 5; i++) expect(w.check(log)).toEqual([]);
  });
  it("covers new problems with a nudge that is still waiting, and retries both if it is dropped", () => {
    const first = recordNudge(
      prior(),
      ["eligible-stalled:0000000000000001"],
      id(1),
      1,
    );
    const both = recordNudge(
      first,
      ["eligible-stalled:0000000000000002"],
      id(1),
      2,
    );
    const input = fixture();
    input.droppedNudges = [id(1)];
    expect(evaluateWatchdog(input, both, settings).state.nudged).toEqual([]);
  });
  it("holds the nudge while the coordinator cannot run or waits for a reply", () => {
    const w = watch();
    for (let i = 0; i < 3; i++)
      expect(
        w.check((input) => {
          stalled(["a", 0])(input);
          input.coordinator.blocked = true;
        }),
      ).toEqual([]);
    expect(w.check(stalled(["a", 0]))).toHaveLength(1);
    const review = (awaitingReply: boolean) => (input: WatchdogInput) => {
      input.queue = [
        {
          id: "coordinator:disposition",
          lane: "coordinator",
          state: "review",
          since: 0,
          lastProgressAt: 0,
          awaitingReply,
        },
      ];
    };
    for (let i = 0; i < 5; i++) expect(w.check(review(true))).toEqual([]);
    expect(w.check(review(false))).toEqual(["review-stalled"]);
  });
  it("bounds remembered problems without forgetting one still present", () => {
    const w = watch();
    w.check(stalled(["a", 0]));
    for (let i = 0; i < 40; i++)
      for (let j = 0; j < 3; j++)
        w.check(
          stalled(
            ["a", 0],
            ...Array.from({ length: 8 }, (_, k): [string, number] => [
              `${i}-${k}`,
              0,
            ]),
          ),
        );
    expect(w.sent()).toBe(41);
  });
  it("calls a coordinator run long from 80% of its own time budget", () => {
    const input = fixture();
    input.coordinator = { turnStartedAt: 0, oldestUnhandledAt: null };
    input.coordinator.maxRunMs = 1125001;
    expect(codes(input)).toEqual([]);
    input.coordinator.maxRunMs = 1125000;
    expect(codes(input)).toEqual(["coordinator-long-turn"]);
  });
});
