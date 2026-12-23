import { defaultCoordinatorRole } from "../project.ts";
/** FAIR-V1: pure scheduling policy. Authority and durable session routing belong to A. */
export type Priority =
  | "urgent-operational"
  | "gate-critical"
  | "normal"
  | "low";
export interface Metadata {
  version: 1;
  priority: Priority;
  dependsOn: {
    taskId: string;
    require: "accepted" | "ready";
    commit: string | null;
  }[];
  reviewOf: { taskId: string; commit: string } | null;
  enqueuedAt: number;
  updatedBy: string;
}
export interface ScheduleTask {
  id: string;
  state: "assigned" | "working" | "blocked" | "ready" | "accepted";
  readyCommit: string | null;
  acceptedCommit: string | null;
  acceptedSourceCommit: string | null;
  metadata: Metadata | null;
}
export interface ScheduleCandidate {
  key: string;
  lane: string;
  taskId: string;
  kind: "control" | "implementation" | "revision" | "resume" | "review";
  enqueuedAt: number;
  authorized: boolean;
  phaseAllowed: boolean;
  ownershipValid: boolean;
  pathsDisjoint: boolean;
  acceptedBase: boolean;
  configLoaded: boolean;
  blocksAcceptance: boolean;
}
export interface ScheduleInput {
  version: 1;
  now: number;
  maxParallel: number;
  coordinatorReserved: boolean;
  coordinatorLane?: string;
  active: { key: string; lane: string }[];
  lanes: {
    lane: string;
    enabled: boolean;
    held: boolean;
    failurePaused: boolean;
    runsLastHour: number;
    maxRunsPerHour: number;
  }[];
  tasks: ScheduleTask[];
  candidates: ScheduleCandidate[];
}
export type ScheduleReason =
  | "ELIGIBLE"
  | "SELECTED"
  | "LANE_SELECTED"
  | "CAPACITY"
  | "COORDINATOR_RESERVED"
  | "UNAUTHORIZED"
  | "PHASE_DISALLOWED"
  | "OWNERSHIP_INVALID"
  | "PATH_OVERLAP"
  | "BASE_UNACCEPTED"
  | "CONFIG_NOT_LOADED"
  | "LANE_DISABLED"
  | "LANE_HELD"
  | "FAILURE_PAUSED"
  | "RATE_LIMITED"
  | "LANE_ACTIVE"
  | "TASK_MISSING"
  | "TASK_FROZEN"
  | "RESUME_NOT_BLOCKED"
  | "REVISION_NOT_READY"
  | "REVISION_PENDING"
  | "REVIEW_PIN_INVALID"
  | "DEPENDENCY_CYCLE"
  | "DEPENDENCY_MISSING"
  | "DEPENDENCY_WAITING"
  | "INVALID_SCHEDULING_METADATA"
  | "INVALID_TASK_STATUS"
  | "SCHEDULE_INPUT_OVERFLOW";
export interface ScheduleEntry {
  key: string;
  lane: string;
  taskId: string;
  status: "eligible" | "selected" | "blocked" | "capacity";
  reason: ScheduleReason;
  position: number | null;
  components: {
    priority: number;
    aging: number;
    unblocks: number;
    review: boolean;
    enqueue: number;
  };
  dependencyIds: string[];
}
export interface ScheduleResult {
  version: 1;
  evaluatedAt: number;
  selected: string[];
  queue: ScheduleEntry[];
}
const priorities = ["urgent-operational", "gate-critical", "normal", "low"];
const id = (x: unknown): x is string =>
  typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9:_./-]{0,199}$/.test(x);
const count = (x: unknown): x is number =>
  Number.isSafeInteger(x) && (x as number) >= 0;
const object = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
/** Per-task scheduling metadata check, shared so a bad task can be isolated instead of failing the whole input. */
export function validMetadata(m: unknown): m is Metadata | null {
  if (m === null) return true;
  if (
    !object(m) ||
    m.version !== 1 ||
    !priorities.includes(m.priority as string) ||
    !count(m.enqueuedAt) ||
    !id(m.updatedBy) ||
    !Array.isArray(m.dependsOn) ||
    m.dependsOn.length > 64
  )
    return false;
  for (const d of m.dependsOn)
    if (
      !object(d) ||
      !id(d.taskId) ||
      !["accepted", "ready"].includes(d.require as string) ||
      !(d.commit === null || id(d.commit))
    )
      return false;
  return !(
    m.reviewOf !== null &&
    (!object(m.reviewOf) || !id(m.reviewOf.taskId) || !id(m.reviewOf.commit))
  );
}
function validate(value: unknown): asserts value is ScheduleInput {
  const fail = () => {
    throw new Error("INVALID_SCHEDULE_INPUT");
  };
  if (!object(value)) return fail();
  const v = value;
  if (
    v.version !== 1 ||
    !count(v.now) ||
    !count(v.maxParallel) ||
    v.maxParallel < 1 ||
    v.maxParallel > 4 ||
    typeof v.coordinatorReserved !== "boolean"
  )
    return fail();
  for (const [field, limit] of [
    ["active", 4],
    ["lanes", 64],
    ["tasks", 1000],
    ["candidates", 1000],
  ] as const)
    if (!Array.isArray(v[field]) || v[field].length > limit) return fail();
  const unique = (items: unknown[], field: string) => {
    const seen = new Set();
    for (const item of items) {
      if (!object(item) || !id(item[field]) || seen.has(item[field]))
        return fail();
      seen.add(item[field]);
    }
  };
  const a = v as unknown as ScheduleInput;
  unique(a.active, "key");
  unique(a.lanes, "lane");
  unique(a.tasks, "id");
  unique(a.candidates, "key");
  for (const r of a.active) if (!id(r.lane)) return fail();
  if (new Set(a.active.map((r) => r.lane)).size !== a.active.length)
    return fail();
  for (const l of a.lanes) {
    if (
      ![l.enabled, l.held, l.failurePaused].every(
        (x) => typeof x === "boolean",
      ) ||
      !count(l.runsLastHour) ||
      !count(l.maxRunsPerHour)
    )
      return fail();
  }
  for (const t of a.tasks) {
    if (
      !["assigned", "working", "blocked", "ready", "accepted"].includes(
        t.state,
      ) ||
      ![t.readyCommit, t.acceptedCommit, t.acceptedSourceCommit].every(
        (x) => x === null || id(x),
      )
    )
      return fail();
    if (!validMetadata(t.metadata)) return fail();
  }
  for (const c of a.candidates) {
    if (
      !id(c.lane) ||
      !id(c.taskId) ||
      !["control", "implementation", "revision", "resume", "review"].includes(
        c.kind,
      ) ||
      !count(c.enqueuedAt) ||
      ![
        c.authorized,
        c.phaseAllowed,
        c.ownershipValid,
        c.pathsDisjoint,
        c.acceptedBase,
        c.configLoaded,
        c.blocksAcceptance,
      ].every((x) => typeof x === "boolean")
    )
      return fail();
  }
}
type TaskProgress = Omit<ScheduleTask, "id" | "metadata">;
const pinned = (t: TaskProgress, commit: string) =>
  (t.state === "ready" && t.readyCommit === commit) ||
  (t.state === "accepted" && t.acceptedSourceCommit === commit);
/** Whether one published dependency is met; also used to warn a manual claim. */
export const dependencySatisfied = (
  dependency: Metadata["dependsOn"][number],
  ref: TaskProgress,
) =>
  dependency.require === "accepted"
    ? ref.state === "accepted" &&
      (dependency.commit === null ||
        dependency.commit === ref.acceptedCommit ||
        dependency.commit === ref.acceptedSourceCommit)
    : dependency.commit !== null && pinned(ref, dependency.commit);
export function evaluateSchedule(input: ScheduleInput): ScheduleResult {
  validate(input);
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const lanes = new Map(input.lanes.map((l) => [l.lane, l]));
  const activeLanes = new Set(input.active.map((a) => a.lane));
  const dependencyCache = new Map<string, ScheduleReason | null>();
  const dependencyReason = (
    taskId: string,
    path = new Set<string>(),
  ): ScheduleReason | null => {
    if (path.has(taskId)) return "DEPENDENCY_CYCLE";
    if (dependencyCache.has(taskId)) return dependencyCache.get(taskId) ?? null;
    const result = inspectDependencies(taskId, path);
    dependencyCache.set(taskId, result);
    return result;
  };
  const inspectDependencies = (
    taskId: string,
    path: Set<string>,
  ): ScheduleReason | null => {
    const t = tasks.get(taskId);
    if (!t) return "DEPENDENCY_MISSING";
    const next = new Set(path).add(taskId);
    // Look at every dependency: one that merely waits must not hide a cycle,
    // which never resolves by itself, or one that nobody was assigned.
    const found = new Set<ScheduleReason>();
    for (const d of t.metadata?.dependsOn ?? []) {
      const ref = tasks.get(d.taskId);
      if (!ref) {
        found.add("DEPENDENCY_MISSING");
        continue;
      }
      // Accepted work is finished: its own old pins no longer bind anyone.
      const nested =
        ref.state === "accepted" ? null : dependencyReason(d.taskId, next);
      if (nested) found.add(nested);
      else if (!dependencySatisfied(d, ref)) found.add("DEPENDENCY_WAITING");
    }
    return (
      (
        [
          "DEPENDENCY_CYCLE",
          "DEPENDENCY_MISSING",
          "DEPENDENCY_WAITING",
        ] as const
      ).find((reason) => found.has(reason)) ?? null
    );
  };
  const rows = input.candidates.map((c) => {
    const t = tasks.get(c.taskId),
      l = lanes.get(c.lane);
    const m = t?.metadata;
    const priority = m ? priorities.indexOf(m.priority) : 2;
    const enqueue = m?.enqueuedAt ?? c.enqueuedAt;
    const aging = Math.min(
      2,
      Math.floor(Math.max(0, input.now - enqueue) / 1800000),
    );
    const review = c.kind === "review" && c.blocksAcceptance;
    const unblocks = input.tasks.filter((other) =>
      other.metadata?.dependsOn.some(
        (d) => d.taskId === c.taskId && d.require === "accepted",
      ),
    ).length;
    const entry: ScheduleEntry = {
      key: c.key,
      lane: c.lane,
      taskId: c.taskId,
      status: "eligible",
      reason: "ELIGIBLE",
      position: null,
      components: { priority, aging, unblocks, review, enqueue },
      dependencyIds: (m?.dependsOn ?? []).map((d) => d.taskId),
    };
    let reason: ScheduleReason | null = null;
    if (!c.authorized) reason = "UNAUTHORIZED";
    else if (!c.phaseAllowed) reason = "PHASE_DISALLOWED";
    else if (!c.ownershipValid) reason = "OWNERSHIP_INVALID";
    else if (!c.pathsDisjoint) reason = "PATH_OVERLAP";
    else if (!c.acceptedBase) reason = "BASE_UNACCEPTED";
    else if (!c.configLoaded) reason = "CONFIG_NOT_LOADED";
    else if (!l?.enabled) reason = "LANE_DISABLED";
    else if (l.held) reason = "LANE_HELD";
    else if (l.failurePaused) reason = "FAILURE_PAUSED";
    else if (l.runsLastHour >= l.maxRunsPerHour) reason = "RATE_LIMITED";
    else if (activeLanes.has(c.lane)) reason = "LANE_ACTIVE";
    else if (!t && c.kind !== "control") reason = "TASK_MISSING";
    else if (
      c.kind === "implementation" &&
      t &&
      !["assigned", "working"].includes(t.state)
    )
      reason = "TASK_FROZEN";
    else if (c.kind === "resume" && t?.state !== "blocked")
      reason = "RESUME_NOT_BLOCKED";
    else if (c.kind === "revision" && t?.state !== "ready")
      reason = "REVISION_NOT_READY";
    else if (
      c.kind === "review" &&
      (!m?.reviewOf ||
        !tasks.has(m.reviewOf.taskId) ||
        !pinned(
          tasks.get(m.reviewOf.taskId) as ScheduleTask,
          m.reviewOf.commit,
        ))
    )
      reason = "REVIEW_PIN_INVALID";
    else if (t) reason = dependencyReason(t.id);
    if (reason) {
      entry.status = "blocked";
      entry.reason = reason;
    }
    const effective = Math.min(
      review ? 1 : 3,
      priority === 0 ? 0 : Math.max(1, priority - aging),
    );
    return { c, entry, effective };
  });
  // Only an authorized correction of a ready task can hold competing work.
  // Genuine corrections retain precedence while waiting on dependencies.
  for (const row of rows)
    if (
      row.entry.status === "eligible" &&
      ["implementation", "resume"].includes(row.c.kind) &&
      rows.some(
        ({ c }) =>
          c.lane === row.c.lane &&
          c.kind === "revision" &&
          c.authorized &&
          c.phaseAllowed &&
          c.ownershipValid &&
          c.pathsDisjoint &&
          c.acceptedBase &&
          c.configLoaded &&
          tasks.get(c.taskId)?.state === "ready",
      )
    ) {
      row.entry.status = "blocked";
      row.entry.reason = "REVISION_PENDING";
    }
  const ascii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  // With a single slot nothing is reserved for coordination, and equally urgent
  // work could keep questions and handoffs waiting for as long as it runs.
  const controlFirst = input.coordinatorReserved ? 0 : 1;
  const isControl = (c: ScheduleCandidate) => Number(c.kind === "control");
  rows.sort(
    (a, b) =>
      a.effective - b.effective ||
      controlFirst * (isControl(b.c) - isControl(a.c)) ||
      b.entry.components.unblocks - a.entry.components.unblocks ||
      a.entry.components.enqueue - b.entry.components.enqueue ||
      ascii(a.c.key, b.c.key),
  );
  const selected: string[] = [];
  const used = new Set(activeLanes);
  let control = input.active.some(
    (a) => a.lane === (input.coordinatorLane ?? defaultCoordinatorRole),
  );
  let position = 0;
  for (const { c, entry } of rows) {
    if (entry.status === "blocked") continue;
    entry.position = ++position;
    if (used.has(c.lane)) {
      entry.status = "capacity";
      entry.reason = "LANE_SELECTED";
      continue;
    }
    const reserve =
      input.coordinatorReserved &&
      !control &&
      !(
        c.kind === "control" &&
        c.lane === (input.coordinatorLane ?? defaultCoordinatorRole)
      )
        ? 1
        : 0;
    if (input.active.length + selected.length >= input.maxParallel - reserve) {
      entry.status = "capacity";
      entry.reason = reserve ? "COORDINATOR_RESERVED" : "CAPACITY";
      continue;
    }
    selected.push(c.key);
    used.add(c.lane);
    if (
      c.kind === "control" &&
      c.lane === (input.coordinatorLane ?? defaultCoordinatorRole)
    )
      control = true;
    entry.status = "selected";
    entry.reason = "SELECTED";
  }
  return {
    version: 1,
    evaluatedAt: input.now,
    selected,
    queue: rows.map((r) => r.entry),
  };
}
