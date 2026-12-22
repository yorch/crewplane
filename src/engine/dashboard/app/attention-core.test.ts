import { expect, it } from "vitest";
import {
  atHourlyLimit,
  currentMonitorAlerts,
  tasksNotAllowed,
} from "./attention-core.js";

const alert = (kind: string, task: string | null = "T1") => ({ kind, task });
const task = (live: object | null, extra: object = {}) => ({
  id: "T1",
  state: "assigned",
  live,
  ...extra,
});
const assigned = { assignment: { owner: "worker" } };

it("shows monitor alerts only from a monitor that is running", () => {
  const alerts = [alert("unclaimed")];
  for (const state of ["stopped", "stale", "error", "not-started"])
    expect(currentMonitorAlerts({ state, alerts }, [task(assigned)])).toEqual(
      [],
    );
  expect(
    currentMonitorAlerts({ state: "running", alerts }, [task(assigned)]),
  ).toEqual(alerts);
  expect(currentMonitorAlerts(undefined, [])).toEqual([]);
});

it("drops alerts the page lists itself and ones the live board shows to be over", () => {
  const shown = (kind: string, live: object | null) =>
    currentMonitorAlerts({ state: "running", alerts: [alert(kind)] }, [
      task(live),
    ]).length;
  for (const kind of ["blocked", "review", "needs-answer", "overdue-answer"])
    expect(shown(kind, assigned)).toBe(0);
  expect(shown("unclaimed", { ...assigned, claim: {} })).toBe(0);
  expect(shown("stale", { ...assigned, status: { state: "working" } })).toBe(1);
  expect(shown("stale", { ...assigned, status: { state: "ready" } })).toBe(0);
  expect(shown("stale", { ...assigned, accepted: {} })).toBe(0);
  expect(shown("stale", null)).toBe(0);
});

it("reports excluded tasks only when an enabled agent owns them", () => {
  const lanes = [
    { lane: "worker", enabled: true },
    { lane: "person", enabled: false },
  ];
  const found = (extra: object, live: object | null = assigned) =>
    tasksNotAllowed([task(live, { allowed: false, ...extra })], lanes).length;
  expect(found({})).toBe(1);
  expect(found({ allowed: true })).toBe(0);
  expect(found({ allowed: null })).toBe(0);
  expect(found({ state: "review" })).toBe(0);
  expect(found({}, { assignment: { owner: "person" } })).toBe(0);
  expect(found({ state: "todo" }, null)).toBe(0);
});

it("calls an agent limited only when nothing else stops it", () => {
  const scheduling = { code: "RATE_LIMITED" };
  expect(atHourlyLimit({ status: "idle", scheduling })).toBe(true);
  expect(atHourlyLimit({ status: "running", scheduling })).toBe(false);
  expect(atHourlyLimit({ status: "standby", scheduling })).toBe(false);
  expect(atHourlyLimit({ status: "idle" })).toBe(false);
});
