import { expect, it } from "vitest";
import { applyHeartbeat, heartbeatOf } from "./heartbeat-core.js";

const shown = () => ({
  headless: {
    checkedAt: "2026-11-08T01:00:05.000Z" as string | null,
    configReload: { outcome: "unchanged", evaluatedAt: "2026-11-08T01:00:05Z" },
    lanes: [{ heartbeatAt: "2026-11-08T01:00:05.000Z" }, { heartbeatAt: null }],
  },
});

it("moves the shown heartbeat forward only", () => {
  const data = shown();
  const next = "2026-11-08T01:00:20.000Z";
  expect(
    applyHeartbeat(data, { checkedAt: next, reloadEvaluatedAt: next }),
  ).toBe(true);
  expect(data.headless).toEqual({
    checkedAt: next,
    configReload: { outcome: "unchanged", evaluatedAt: next },
    lanes: [{ heartbeatAt: next }, { heartbeatAt: null }],
  });
  // A late ping, a ping without one, or a page without a supervisor.
  expect(applyHeartbeat(data, heartbeatOf(shown()))).toBe(false);
  expect(applyHeartbeat(data, undefined)).toBe(false);
  expect(data.headless.checkedAt).toBe(next);
  expect(applyHeartbeat({ headless: null }, { checkedAt: next })).toBe(false);
  const never = shown();
  never.headless.checkedAt = null;
  expect(applyHeartbeat(never, { checkedAt: next })).toBe(false);
  expect(never.headless.checkedAt).toBeNull();
});
