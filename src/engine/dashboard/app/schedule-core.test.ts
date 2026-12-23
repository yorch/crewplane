import { describe, expect, it } from "vitest";
import type { ScheduleReason } from "../../fair-scheduler.ts";
import { isQueued, scheduleText } from "./schedule-core.js";

const lane = (code: string | null, status = "idle") => ({
  status,
  scheduling: { code },
});

describe("why an agent is not running", () => {
  it("calls an agent that waits for a slot queued, not idle", () => {
    const running = { state: "running" };
    expect(isQueued(running, lane("COORDINATOR_RESERVED"))).toBe(true);
    expect(isQueued(running, lane("CAPACITY"))).toBe(true);
    expect(isQueued(running, lane("NO_PENDING_EVENT"))).toBe(false);
    expect(isQueued(running, lane("DEPENDENCY_WAITING"))).toBe(false);
    expect(isQueued(running, lane("CAPACITY", "paused"))).toBe(false);
    // A queue nobody works on any more is no queue.
    expect(isQueued({ state: "stale" }, lane("CAPACITY"))).toBe(false);
    expect(isQueued(null, lane("CAPACITY"))).toBe(false);
  });
  it("says it in a sentence", () => {
    expect(scheduleText(lane("COORDINATOR_RESERVED"))).toBe(
      "One run slot is kept for the coordinator and the others are in use. It starts when another agent's run ends.",
    );
    expect(scheduleText(lane("CAPACITY", "running"))).toBe(
      "It is running now.",
    );
    expect(scheduleText(lane(null))).toBe(
      "No scheduling information was recorded.",
    );
    expect(scheduleText(lane("toString"))).toBe(
      "The supervisor gave a reason this page does not know: toString",
    );
  });
  it("has a sentence for every reason the scheduler gives", () => {
    // `satisfies` makes a new reason a type error here.
    const reasons = Object.keys({
      ELIGIBLE: 1,
      SELECTED: 1,
      RATE_LIMITED: 1,
      SCHEDULE_INPUT_OVERFLOW: 1,
      INVALID_SCHEDULING_METADATA: 1,
      INVALID_TASK_STATUS: 1,
      DEPENDENCY_WAITING: 1,
      DEPENDENCY_CYCLE: 1,
      DEPENDENCY_MISSING: 1,
      REVISION_PENDING: 1,
      COORDINATOR_RESERVED: 1,
      CAPACITY: 1,
      LANE_SELECTED: 1,
      LANE_ACTIVE: 1,
      LANE_HELD: 1,
      LANE_DISABLED: 1,
      FAILURE_PAUSED: 1,
      UNAUTHORIZED: 1,
      PHASE_DISALLOWED: 1,
      OWNERSHIP_INVALID: 1,
      PATH_OVERLAP: 1,
      BASE_UNACCEPTED: 1,
      CONFIG_NOT_LOADED: 1,
      TASK_MISSING: 1,
      TASK_FROZEN: 1,
      RESUME_NOT_BLOCKED: 1,
      REVISION_NOT_READY: 1,
      REVIEW_PIN_INVALID: 1,
    } satisfies Record<ScheduleReason, 1>);
    for (const code of [
      ...reasons,
      "STOPPED",
      "DECISION_PAUSED",
      "NO_PROGRESS_PAUSED",
      "NO_PENDING_EVENT",
    ])
      expect(scheduleText(lane(code))).not.toContain(code);
  });
});
