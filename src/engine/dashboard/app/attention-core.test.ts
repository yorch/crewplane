import { expect, it } from "vitest";
import {
  atHourlyLimit,
  currentMonitorAlerts,
  holdPending,
  isCheckpointed,
  runningNote,
  runningProcesses,
  staleText,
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

it("names a hold only while the agent still runs, and a checkpoint only when saved", () => {
  expect(holdPending({ held: true, status: "running" })).toBe(true);
  expect(holdPending({ held: true, status: "paused" })).toBe(false);
  expect(holdPending({ status: "running" })).toBe(false);
  const task = (state: string, checkpointed?: boolean) => ({
    state,
    live: { status: { checkpointed } },
  });
  expect(isCheckpointed(task("blocked", true))).toBe(true);
  expect(isCheckpointed(task("blocked"))).toBe(false);
  expect(isCheckpointed(task("working", true))).toBe(false);
  expect(isCheckpointed(undefined)).toBe(false);
});

const lane = (id: string, pid: number | null, alive: boolean | null) => ({
  lane: id,
  pid,
  processAlive: alive,
  reportedProcessStatus: pid ? "running" : "idle",
});
const left = (id: string, pid: number) => ({ lane: id, pid });

it("counts every live agent process once, whoever watches it", () => {
  const of = (headless: object | undefined) => {
    const found = runningProcesses(headless);
    return [found.count, runningNote(found)];
  };
  const lanes = [
    lane("a", 11, true),
    lane("b", 12, true),
    lane("c", null, null),
  ];
  expect(of({ state: "running", lanes })).toEqual([2, ""]);
  // Frozen: it holds its lease, so nothing is listed as unsupervised.
  expect(of({ state: "stale", lanes, unsupervisedRuns: [] })).toEqual([
    2,
    "2 not reported by the supervisor",
  ]);
  // Just killed: the heartbeat still looks fresh and both lists name them.
  const unsupervisedRuns = [left("a", 11), left("b", 12)];
  expect(of({ state: "running", lanes, unsupervisedRuns })).toEqual([
    2,
    "2 unsupervised",
  ]);
  expect(of({ state: "stale", lanes, unsupervisedRuns })).toEqual([
    2,
    "2 unsupervised",
  ]);
  expect(
    of({ state: "stale", lanes, unsupervisedRuns: [left("a", 11)] }),
  ).toEqual([2, "1 unsupervised, 1 not reported by the supervisor"]);
  expect(of({ state: "stopped", lanes: [lane("a", 11, false)] })).toEqual([
    0,
    "",
  ]);
});

it("never turns an unknown process into a zero", () => {
  const count = (headless: object | undefined) =>
    runningProcesses(headless).count;
  expect(count(undefined)).toBeNull();
  expect(count({ state: "unavailable", lanes: [] })).toBeNull();
  expect(count({ state: "running", lanes: [lane("a", 11, null)] })).toBeNull();
  expect(
    count({
      state: "unavailable",
      lanes: [],
      unsupervisedRuns: [left("a", 11)],
    }),
  ).toBe(1);
  const mixed = runningProcesses({
    state: "running",
    lanes: [lane("a", 11, null), lane("b", 12, true)],
  });
  expect(mixed.count).toBe(1);
  expect(runningNote(mixed)).toBe("1 cannot be checked");
});

it("names the agent and its process when a stale agent still runs", () => {
  expect(staleText(lane("builder", 41, true)).title).toBe(
    "builder is still running (PID 41), but the supervisor is not reporting",
  );
  expect(staleText(lane("builder", 41, false)).title).toBe(
    "builder process is stale",
  );
  expect(staleText(lane("builder", 41, null)).title).toBe(
    "builder may still be running (PID 41)",
  );
});
