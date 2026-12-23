import { expect, it } from "vitest";
import { operatorNote, validState } from "./control-policy.ts";
import type { snapshot } from "./dashboard.ts";
import { evaluateOrchestration } from "./orchestration.ts";
import type { Config, RecordState, State } from "./supervisor.ts";

type Board = Awaited<ReturnType<typeof snapshot>>;
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing synthetic fixture");
  return value;
}
const now = Date.parse("2026-11-08T00:00:00Z");
const config: Config = {
  version: 1,
  root: process.cwd(),
  binary: process.execPath,
  allowedTasks: ["P1-01", "P1-02", "P1-03"],
  maxParallel: 4,
  intervalSeconds: 1,
  maxRunMinutes: 1,
  maxRunsPerHour: 20,
  confirmedStoppedAt: new Date(now).toISOString(),
  lanes: {
    coordinator: { enabled: true },
    B: { enabled: true },
    C: { enabled: true },
    reviewer: { enabled: true },
    visual: { enabled: true },
  },
};
const state = (): State => ({
  version: 1,
  running: true,
  pid: 1,
  checkedAt: new Date(now).toISOString(),
  draining: false,
  held: [],
  commands: [],
  records: {},
  notices: {},
});
const task = (id: string, owner = "B", status = "assigned") => ({
  id,
  state: status === "ready" ? "review" : status,
  live: {
    task: id,
    assignment: {
      owner,
      baseCommit: "a".repeat(40),
      at: new Date(now - 100000).toISOString(),
      text: "fixture",
    },
    claim: null,
    status:
      status === "assigned"
        ? null
        : {
            state: status,
            commit: status === "ready" ? "b".repeat(40) : null,
            at: new Date(now - 50000).toISOString(),
            text: "fixture",
          },
    accepted: null,
  },
});
const board = (tasks: unknown[]): Board =>
  ({ tasks, messages: [], unanswered: [] }) as unknown as Board;
const message = (id: string, task: string, to = "B", kind = "request") => ({
  id,
  task,
  from: "coordinator",
  to,
  kind,
  replyTo: null,
  assignmentId: new Date(now - 100000).toISOString(),
  reviewCommit: "b".repeat(40),
  at: new Date(now - 20000).toISOString(),
  text: "Synthetic controlled request",
});
const remember = (
  s: State,
  w: NonNullable<ReturnType<typeof evaluateOrchestration>["work"][number]>,
  extra: Partial<RecordState> = {},
) => {
  s.records[w.key] = {
    key: w.key,
    lane: w.lane,
    task: w.task,
    cwd: process.cwd(),
    status: "idle",
    reason: "",
    seen: w.events,
    runs: [],
    finishedAt: new Date(now - 20000).toISOString(),
    noProgress: 0,
    inputTokens: 0,
    outputTokens: 0,
    ...extra,
  };
};
it("starts an independent new assignment behind an older frozen submission and never consumes its messages in the wrong session", () => {
  const b = board([task("P1-01", "B", "ready"), task("P1-02")]);
  b.messages.push(message("new-only", "P1-02", "B", "answer"));
  const r = evaluateOrchestration(b, state(), config, now);
  const w = r.work.find((w) => w.lane === "B");
  expect(w?.task).toBe("P1-02");
  expect(w?.events).toContain("message:new-only");
  b.messages.push(message("old-fix", "P1-01"));
  b.unanswered.push(must(b.messages[1]));
  const revision = evaluateOrchestration(b, state(), config, now).work.find(
    (w) => w.lane === "B",
  );
  expect(revision?.task).toBe("P1-01");
  expect(revision?.events).not.toContain("message:new-only");
});
it("asks a working task to checkpoint before an older revision, then resumes the original task key without overlap", () => {
  const old = task("P1-01", "B", "ready");
  const current = task("P1-02", "B", "working");
  const b = board([old, current]);
  const request = message("old-fix", "P1-01");
  b.messages.push(request);
  b.unanswered.push(request);
  let r = evaluateOrchestration(b, state(), config, now);
  expect(r.work.find((w) => w.lane === "B")?.task).toBe("P1-02");
  expect(r.work.find((w) => w.lane === "B")?.reason).toContain(
    "safe checkpoint",
  );
  must(must(must(b.tasks[1]).live).status).state = "blocked";
  must(must(must(b.tasks[1]).live).status).checkpointed = true;
  r = evaluateOrchestration(b, state(), config, now);
  expect(r.work.find((w) => w.lane === "B")?.task).toBe("P1-01");
  const s = state();
  remember(s, must(r.work.find((w) => w.lane === "B")), {
    status: "running",
    pid: 1,
  });
  expect(
    evaluateOrchestration(b, s, config, now).work.some((w) => w.lane === "B"),
  ).toBe(false);
  b.unanswered = [];
  r = evaluateOrchestration(b, state(), config, now);
  expect(r.work.find((w) => w.lane === "B")?.task).toBe("P1-02");
});
it("wakes blocked authors only for a fresh task-specific coordinator answer", () => {
  const b = board([task("P1-01", "B", "blocked")]);
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  b.messages.push(message("unrelated", "P1-02", "B", "answer"));
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  b.messages.push(message("resolution", "P1-01", "B", "answer"));
  const s = state();
  const w = evaluateOrchestration(b, s, config, now).work.find(
    (w) => w.lane === "B",
  );
  expect(w?.task).toBe("P1-01");
  remember(s, must(w));
  expect(
    evaluateOrchestration(b, s, config, now).work.some((w) => w.lane === "B"),
  ).toBe(false);
});
it("sends one coordinator planning event per backlog/acceptance revision, without auto-authorizing backlog work", () => {
  const backlog = {
    id: "P2-03",
    state: "todo",
    documentedStatus: "queued",
    live: null,
  };
  const b = board([backlog]);
  const s = state();
  const r = evaluateOrchestration(b, s, config, now);
  expect(r.work.map((w) => w.lane)).toEqual(["coordinator"]);
  expect(r.planning?.taskIds).toEqual(["P2-03"]);
  remember(s, must(r.work[0]), { finalState: "ready" });
  expect(evaluateOrchestration(b, s, config, now).work).toEqual([]);
  const accepted = task("P1-01");
  const row = accepted as unknown as Board["tasks"][number];
  must(row.live).accepted = {
    commit: "c".repeat(40),
    at: new Date(now).toISOString(),
    text: "accepted",
  };
  b.tasks.push(row);
  expect(
    evaluateOrchestration(b, s, config, now).work.map((w) => w.lane),
  ).toEqual(["coordinator"]);
  s.held = ["coordinator"];
  expect(evaluateOrchestration(b, s, config, now).work).toEqual([]);
});
it("enforces explicit dependencies, deterministic priority and actual hourly budgets through composed scheduling", () => {
  const b = board([task("P1-01"), task("P1-02", "C")]);
  must(must(b.tasks[0]).live).scheduling = {
    version: 1,
    priority: "urgent-operational",
    dependsOn: [{ taskId: "P1-03", require: "accepted", commit: null }],
    reviewOf: null,
    enqueuedAt: now - 1000,
    updatedBy: "coordinator",
  };
  let r = evaluateOrchestration(b, state(), config, now);
  expect(r.queue.queue.find((q) => q.taskId === "P1-01")?.reason).toBe(
    "DEPENDENCY_MISSING",
  );
  expect(r.work.some((w) => w.lane === "C")).toBe(true);
  const dep = task("P1-03") as unknown as Board["tasks"][number];
  must(dep.live).accepted = {
    commit: "c".repeat(40),
    at: new Date(now).toISOString(),
    text: "accepted",
  };
  b.tasks.push(dep);
  r = evaluateOrchestration(b, state(), config, now);
  expect(r.work.map((w) => w.lane).indexOf("B")).toBeLessThan(
    r.work.map((w) => w.lane).indexOf("C"),
  );
  const s = state();
  remember(s, must(r.work.find((w) => w.lane === "B")), {
    runs: Array(20).fill(now),
  });
  r = evaluateOrchestration(b, s, config, now);
  expect(r.queue.queue.find((q) => q.taskId === "P1-01")?.reason).toBe(
    "RATE_LIMITED",
  );
});
it("preserves failure holds, honors fresh broadcasts and caps simultaneous native lanes", () => {
  const b = board([task("P1-01")]);
  const s = state();
  const w = must(
    evaluateOrchestration(b, s, config, now).work.find((w) => w.lane === "B"),
  );
  remember(s, w, { waitingForEvent: true });
  b.messages.push({
    ...message("broadcast", "P1-01"),
    to: "all",
    kind: "answer",
  });
  expect(
    evaluateOrchestration(b, s, config, now).work.some((w) => w.lane === "B"),
  ).toBe(true);
  must(s.records[w.key]).status = "paused";
  expect(
    evaluateOrchestration(b, s, config, now).work.some((w) => w.lane === "B"),
  ).toBe(false);
  must(s.records[w.key]).status = "running";
  must(s.records[w.key]).pid = 1;
  expect(
    evaluateOrchestration(b, s, { ...config, maxParallel: 1 }, now).work,
  ).toEqual([]);
});
it("rejects stale typed review pins but keeps legacy brief provenance explicitly unknown", () => {
  const b = board([task("P1-01", "B", "ready")]);
  const request = {
    ...message("review", "P1-01", "reviewer"),
    reviewCommit: "c".repeat(40),
  };
  b.messages.push(request);
  b.unanswered.push(request);
  expect(
    evaluateOrchestration(b, state(), config, now).queue.queue.find(
      (q) => q.lane === "reviewer",
    )?.reason,
  ).toBe("REVIEW_PIN_INVALID");
  delete (request as { reviewCommit?: string }).reviewCommit;
  const w = evaluateOrchestration(b, state(), config, now).work.find(
    (w) => w.lane === "reviewer",
  );
  expect(w).toBeUndefined();
});

it("does not rerun a completed correction or let its stale request block the checkpointed task", () => {
  const b = board([task("P1-01", "B", "ready"), task("P1-02", "B", "blocked")]);
  must(must(must(b.tasks[1]).live).status).checkpointed = true;
  const request = message("fix", "P1-01");
  b.messages.push(request);
  b.unanswered.push(request);
  const s = state();
  const initial = evaluateOrchestration(b, s, config, now).work.find(
    (w) => w.task === "P1-01",
  );
  remember(s, must(initial), { finalState: "ready" });
  const next = evaluateOrchestration(b, s, config, now);
  expect(next.work.find((w) => w.lane === "B")?.task).toBe("P1-02");
  expect(next.work.some((w) => w.task === "P1-01")).toBe(false);
});
it("does not let fresh answers or urgent priority on a checkpoint bypass an outstanding original correction", () => {
  const b = board([task("P1-01", "B", "ready"), task("P1-02", "B", "blocked")]);
  must(must(must(b.tasks[1]).live).status).checkpointed = true;
  must(must(b.tasks[1]).live).scheduling = {
    version: 1,
    priority: "urgent-operational",
    dependsOn: [],
    reviewOf: null,
    enqueuedAt: now - 100000,
    updatedBy: "coordinator",
  };
  const request = message("fix", "P1-01");
  b.messages.push(request, message("fresh", "P1-02", "B", "answer"));
  b.unanswered.push(request);
  expect(
    evaluateOrchestration(b, state(), config, now).work.find(
      (w) => w.lane === "B",
    )?.task,
  ).toBe("P1-01");
});
it("legacy reviewers cannot consume the slot reserved for coordinator when coordinator has no pending turn", () => {
  const b = board([task("P1-01")]);
  const s = state();
  const initial = evaluateOrchestration(b, s, config, now);
  remember(s, must(initial.work.find((w) => w.lane === "coordinator")), {
    finalState: "ready",
  });
  // Three reviews share only two reviewer lanes and one author; with an extra author,
  // the fourth worker must wait even though legacy reviews have kind control.
  const request: Board["messages"][number] = {
    ...message("review", "P1-01", "reviewer"),
  };
  delete request.reviewCommit;
  b.messages.push(request);
  b.unanswered.push(request);
  b.tasks.push(task("P1-02", "C") as unknown as Board["tasks"][number]);
  s.records.external = {
    ...must(s.records["coordinator:control"]),
    key: "external",
    lane: "visual",
    task: "P1-03",
    status: "running",
    pid: 1,
  };
  const next = evaluateOrchestration(b, s, config, now);
  expect(next.work.length).toBe(2);
  expect(next.work.some((w) => w.lane === "reviewer")).toBe(false);
});

it("serializes known overlapping delegated scopes across lanes and refuses overlap with an active writer", () => {
  const b = board([task("P1-01"), task("P1-02", "C")]);
  must(must(b.tasks[0]).live).scope = { version: 1, paths: ["scripts/shared"] };
  must(must(b.tasks[1]).live).scope = {
    version: 1,
    paths: ["scripts/shared/file.ts"],
  };
  const s = state();
  let r = evaluateOrchestration(b, s, config, now);
  expect(r.work.filter((w) => w.lane === "B" || w.lane === "C")).toHaveLength(
    1,
  );
  expect(r.queue.queue.some((q) => q.reason === "PATH_OVERLAP")).toBe(true);
  remember(s, must(r.work.find((w) => w.lane === "B")), {
    status: "running",
    pid: 1,
  });
  r = evaluateOrchestration(b, s, config, now);
  expect(r.work.some((w) => w.lane === "C")).toBe(false);
  expect(r.queue.queue.find((q) => q.taskId === "P1-02")?.reason).toBe(
    "PATH_OVERLAP",
  );
});
it("checkpoints an uncheckpointed blocked sibling before required corrections", () => {
  const b = board([task("P1-01", "B", "ready"), task("P1-02", "B", "blocked")]);
  const request = message("fix", "P1-01");
  b.messages.push(request);
  b.unanswered.push(request);
  const first = evaluateOrchestration(b, state(), config, now);
  expect(first.work.find((w) => w.lane === "B")?.task).toBe("P1-02");
  expect(first.work.find((w) => w.lane === "B")?.reason).toContain(
    "checkpoint",
  );
  must(must(must(b.tasks[1]).live).status).checkpointed = true;
  expect(
    evaluateOrchestration(b, state(), config, now).work.find(
      (w) => w.lane === "B",
    )?.task,
  ).toBe("P1-01");
});
it("resumes blocked work from an assignment-bound coordinator request", () => {
  const b = board([task("P1-01", "B", "blocked")]);
  const request: Board["messages"][number] = { ...message("resume", "P1-01") };
  delete request.reviewCommit;
  b.messages.push(request);
  b.unanswered.push(request);
  expect(
    evaluateOrchestration(b, state(), config, now).work.find(
      (w) => w.lane === "B",
    )?.reason,
  ).toContain("Resume this task");
});
it("does not reuse requests across assignment or frozen revision identities", () => {
  const b = board([task("P1-01", "B", "ready")]);
  const request = { ...message("old", "P1-01"), assignmentId: "previous" };
  b.messages.push(request);
  b.unanswered.push(request);
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  request.assignmentId = new Date(now - 100000).toISOString();
  request.reviewCommit = "c".repeat(40);
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
});
it("schedules maximum identity lengths and large accepted history", () => {
  const id = `T${"x".repeat(95)}`,
    lane = `W${"x".repeat(63)}`;
  const history = Array.from({ length: 1001 }, (_, i) => ({
    ...task(`T-${i}`),
    live: { ...task(`T-${i}`).live, accepted: { commit: "a".repeat(40) } },
  }));
  const b = board([...history, task(id, lane)]);
  const c = {
    ...config,
    allowedTasks: [id],
    lanes: {
      coordinator: { enabled: true },
      [lane]: { enabled: true, sessionEpoch: "e".repeat(64) },
    },
  };
  const work = evaluateOrchestration(b, state(), c, now).work.find(
    (w) => w.lane === lane,
  );
  expect(work?.task).toBe(id);
  expect(work?.key).toMatch(/^work:[a-f0-9]{64}$/);
});
it("serializes a reassigned task against a running prior native key", () => {
  const b = board([task("P1-01", "C")]);
  must(must(b.tasks[0]).live).scope = {
    version: 1,
    paths: ["src"],
  };
  const s = state();
  s.records.old = {
    key: "old",
    lane: "B",
    task: "P1-01",
    cwd: "/old",
    status: "running",
    reason: "",
    seen: [],
    runs: [],
    noProgress: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  expect(
    evaluateOrchestration(b, s, config, now).queue.queue.find(
      (q) => q.lane === "C",
    )?.reason,
  ).toBe("PATH_OVERLAP");
});
it("retains accepted dependency truth when dropping unrelated accepted history", () => {
  const accepted = task("P1-01");
  const b = board([
    {
      ...accepted,
      live: {
        ...accepted.live,
        accepted: { commit: "a".repeat(40), sourceCommit: "b".repeat(40) },
      },
    },
    task("P1-02"),
  ]);
  must(must(b.tasks[1]).live).scheduling = {
    version: 1,
    priority: "normal",
    dependsOn: [
      { taskId: "P1-01", require: "accepted", commit: "b".repeat(40) },
    ],
    reviewOf: null,
    enqueuedAt: now - 1000,
    updatedBy: "coordinator",
  };
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.task === "P1-02",
    ),
  ).toBe(true);
  must(must(must(b.tasks[0]).live).accepted).sourceCommit = "c".repeat(40);
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.task === "P1-02",
    ),
  ).toBe(false);
});
it("preserves more than 1000 relevant accepted dependency records without a controller fault", () => {
  const metadata = (
    dependsOn: { taskId: string; require: "accepted"; commit: null }[],
  ) => ({
    version: 1 as const,
    priority: "normal" as const,
    dependsOn,
    reviewOf: null,
    enqueuedAt: now - 1000,
    updatedBy: "coordinator",
  });
  const dependency = (taskId: string) => ({
    taskId,
    require: "accepted" as const,
    commit: null,
  });
  const accepted = (
    id: string,
    dependsOn: ReturnType<typeof dependency>[] = [],
  ) => ({
    ...task(id),
    live: {
      ...task(id).live,
      accepted: { commit: "a".repeat(40) },
      scheduling: metadata(dependsOn),
    },
  });
  const leaves = Array.from({ length: 1024 }, (_, i) => accepted(`leaf-${i}`));
  const parents = Array.from({ length: 64 }, (_, i) =>
    accepted(
      `parent-${i}`,
      Array.from({ length: 16 }, (_, j) => dependency(`leaf-${i * 16 + j}`)),
    ),
  );
  const b = board([...leaves, ...parents, task("P1-01")]);
  must(must(b.tasks.at(-1)).live).scheduling = metadata(
    parents.map((t) => dependency(t.id)),
  );
  const result = evaluateOrchestration(b, state(), config, now);
  expect(result.work.some((work) => work.task === "P1-01")).toBe(false);
  expect(result.queue.queue.find((row) => row.taskId === "P1-01")?.reason).toBe(
    "SCHEDULE_INPUT_OVERFLOW",
  );
});
it("uses compact message boundaries without dropping unseen messages at the same timestamp", () => {
  const b = board([task("P1-01"), task("P1-02", "C", "ready")]);
  const old = message("old", "P1-01", "coordinator", "answer");
  b.messages.push(old);
  const s = state();
  const initial = evaluateOrchestration(b, s, config, now).work.find(
    (w) => w.lane === "coordinator",
  );
  remember(s, must(initial), {
    seen: must(initial).events.filter((event) => !event.startsWith("message:")),
    seenMessagesThrough: old.at,
    seenMessagesAtBoundary: [old.id],
    finalState: "waiting",
    waitingForEvent: true,
  });
  expect(
    evaluateOrchestration(b, s, config, now).work.some(
      (w) => w.lane === "coordinator",
    ),
  ).toBe(false);
  const earlier = {
    ...old,
    id: "earlier",
    at: new Date(Date.parse(old.at) - 1).toISOString(),
  };
  b.messages.push(earlier);
  expect(
    evaluateOrchestration(b, s, config, now).work.some(
      (w) => w.lane === "coordinator",
    ),
  ).toBe(false);
  b.messages.push({ ...old, id: "same-time-new" });
  const next = evaluateOrchestration(b, s, config, now).work.find(
    (w) => w.lane === "coordinator",
  );
  expect(next?.events).toContain("message:same-time-new");
  expect(next?.events).toContain(`ready:P1-02:${"b".repeat(40)}`);
  expect(next?.events).not.toContain("message:old");
  expect(next?.events).not.toContain("message:earlier");
});
it("does not resume blocked work from a compacted answer but permits a new same-time answer", () => {
  const b = board([task("P1-01", "B", "blocked")]);
  const answer = message("old-answer", "P1-01", "B", "answer");
  b.messages.push(answer);
  const s = state();
  const first = must(
    evaluateOrchestration(b, s, config, now).work.find((w) => w.lane === "B"),
  );
  remember(s, first, {
    seen: [],
    seenMessagesThrough: answer.at,
    seenMessagesAtBoundary: [answer.id],
    waitingForEvent: true,
    finalState: "waiting",
  });
  expect(
    evaluateOrchestration(b, s, config, now).work.some((w) => w.lane === "B"),
  ).toBe(false);
  b.messages.push({ ...answer, id: "new-answer" });
  expect(
    evaluateOrchestration(b, s, config, now).work.find((w) => w.lane === "B")
      ?.events,
  ).toContain("message:new-answer");
});
it("bounds active frozen submissions without letting excluded old work fault authorized scheduling", () => {
  const frozen = Array.from({ length: 1100 }, (_, i) =>
    task(`old-${i}`, "B", "ready"),
  );
  const b = board([...frozen, task("P1-01", "C")]);
  for (const old of frozen) {
    const request = message(`fix-${old.id}`, old.id);
    b.messages.push(request);
    b.unanswered.push(request);
  }
  const result = evaluateOrchestration(
    b,
    state(),
    { ...config, allowedTasks: ["P1-01"] },
    now,
  );
  expect(result.work.some((work) => work.task === "P1-01")).toBe(true);
  expect(result.work.some((work) => work.lane === "B")).toBe(false);
  expect(
    result.queue.queue.some((row) => row.reason === "SCHEDULE_INPUT_OVERFLOW"),
  ).toBe(true);
});
it("bounds more than 1000 exact review requests with explicit overflow coverage", () => {
  const b = board([task("P1-01", "B", "ready")]);
  for (let i = 0; i < 1100; i++) {
    const request = message(`review-${i}`, "P1-01", "reviewer");
    b.messages.push(request);
    b.unanswered.push(request);
  }
  const result = evaluateOrchestration(b, state(), config, now);
  expect(result.work.filter((work) => work.lane === "reviewer")).toHaveLength(
    1,
  );
  expect(
    result.queue.queue.filter((row) => row.lane === "reviewer"),
  ).toHaveLength(1100);
  expect(
    result.queue.queue.some((row) => row.reason === "SCHEDULE_INPUT_OVERFLOW"),
  ).toBe(true);
});
it("counts retained and compacted hourly runs without deduplicating same-time turns", () => {
  const b = board([task("P1-01")]);
  const s = state();
  const work = must(
    evaluateOrchestration(b, s, config, now).work.find((w) => w.lane === "B"),
  );
  remember(s, work, { seen: [], runs: [now - 1000] });
  s.retiredRuns = { B: [now - 1000, now - 1000, now - 3600000, now + 1] };
  const limited = { ...config, maxRunsPerHour: 3 };
  expect(
    evaluateOrchestration(b, s, limited, now).queue.queue.find(
      (row) => row.lane === "B",
    )?.reason,
  ).toBe("RATE_LIMITED");
  s.retiredRuns.B = [now - 1000, now - 3600000, now + 1];
  expect(
    evaluateOrchestration(b, s, limited, now).work.some(
      (work) => work.lane === "B",
    ),
  ).toBe(true);
});
it("resumes a blocked owner only from a valid scoped peer answer or coordinator decision", () => {
  const b = board([task("P1-01", "B", "blocked")]);
  const assignmentId = new Date(now - 100000).toISOString();
  const question = {
    ...message("peer-question", "P1-01", "C", "question"),
    from: "B",
    assignmentId,
  };
  const answer = {
    ...message("peer-answer", "P1-01", "B", "answer"),
    from: "C",
    replyTo: question.id,
    assignmentId,
  };
  b.messages.push(question, answer);
  expect(
    evaluateOrchestration(b, state(), config, now).work.find(
      (w) => w.lane === "B",
    )?.reason,
  ).toContain("Resume this task");
  answer.assignmentId = "old-assignment";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  answer.assignmentId = assignmentId;
  question.assignmentId = "old-assignment";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  question.assignmentId = assignmentId;
  answer.replyTo = "unrelated";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  answer.replyTo = question.id;
  question.from = "C";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  question.from = "B";
  answer.to = "all";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(false);
  question.to = "all";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (w) => w.lane === "B",
    ),
  ).toBe(true);
});
it("routes an unanswered peer dependency question to coordinator triage without authorizing peer work", () => {
  const b = board([task("P1-01", "B", "blocked")]);
  const s = state();
  remember(
    s,
    must(
      evaluateOrchestration(b, s, config, now).work.find(
        (work) => work.lane === "coordinator",
      ),
    ),
    { finalState: "waiting", waitingForEvent: true },
  );
  const question = {
    ...message("peer-blocker", "P1-01", "C", "question"),
    from: "B",
  };
  b.messages.push(question);
  b.unanswered.push(question);
  const result = evaluateOrchestration(b, s, config, now);
  expect(
    result.work.find((work) => work.lane === "coordinator")?.events,
  ).toContain("message:peer-blocker");
  expect(result.work.some((work) => work.lane === "C")).toBe(false);
  question.assignmentId = "previous-assignment";
  expect(
    evaluateOrchestration(b, s, config, now).work.some(
      (work) => work.lane === "coordinator",
    ),
  ).toBe(false);
});
it("blocks task replacement and overlapping scopes for retained process ownership", () => {
  for (const identity of [
    { pid: 123 },
    { processGroupId: 123 },
    { cleanupUnverified: true },
  ]) {
    for (const sameTask of [false, true]) {
      const b = board([task("P1-01", "C")]);
      if (!sameTask) {
        b.tasks.push(
          task("P1-02", "B", "ready") as unknown as Board["tasks"][number],
        );
        must(must(b.tasks[1]).live).scope = { version: 1, paths: ["src"] };
      }
      must(must(b.tasks[0]).live).scope = { version: 1, paths: ["src"] };
      const s = state();
      s.records.old = {
        key: "old",
        lane: "B",
        task: sameTask ? "P1-01" : "P1-02",
        cwd: "/old",
        status: "paused",
        reason: "cleanup pending",
        seen: [],
        runs: [],
        noProgress: 0,
        inputTokens: 0,
        outputTokens: 0,
        ...identity,
      };
      expect(
        evaluateOrchestration(b, s, config, now).queue.queue.find(
          (row) => row.lane === "C",
        )?.reason,
      ).toBe("PATH_OVERLAP");
    }
  }
});
it("checkpoints the blocked writer ahead of a correction with a third unclaimed or checkpointed sibling", () => {
  for (const checkpointed of [false, true]) {
    const third = task("P1-03", "B", checkpointed ? "blocked" : "assigned");
    if (third.live.status)
      third.live.status = {
        ...third.live.status,
        checkpointed: true,
      } as typeof third.live.status;
    const b = board([
      task("P1-01", "B", "ready"),
      task("P1-02", "B", "blocked"),
      third,
    ]);
    const request = message("three-sibling-correction", "P1-01");
    b.messages.push(request);
    b.unanswered.push(request);
    expect(
      evaluateOrchestration(b, state(), config, now).work.find(
        (work) => work.lane === "B",
      )?.task,
    ).toBe("P1-02");
    must(must(must(b.tasks[1]).live).status).checkpointed = true;
    expect(
      evaluateOrchestration(b, state(), config, now).work.find(
        (work) => work.lane === "B",
      )?.task,
    ).toBe("P1-01");
  }
});
it("never schedules an unclaimed sibling while its lane claim would be refused", () => {
  const b = board([
    task("P1-01", "B", "ready"),
    task("P1-02", "B", "blocked"),
    task("P1-03", "B"),
  ]);
  const result = evaluateOrchestration(b, state(), config, now);
  expect(result.queue.queue.find((row) => row.taskId === "P1-03")?.reason).toBe(
    "OWNERSHIP_INVALID",
  );
  expect(result.work.some((work) => work.task === "P1-03")).toBe(false);
  must(must(must(b.tasks[0]).live).status).state = "working";
  const correction = evaluateOrchestration(b, state(), config, now);
  expect(
    correction.queue.queue.find((row) => row.taskId === "P1-03")?.reason,
  ).toBe("OWNERSHIP_INVALID");
  expect(correction.work.some((work) => work.task === "P1-03")).toBe(false);
});
it("continues the owner across turns after a coordinator closes a pinned peer question", () => {
  const b = board([task("P1-01", "B", "blocked")]);
  const question = {
    ...message("triaged-question", "P1-01", "C", "question"),
    from: "B",
  };
  const answer = {
    ...message("triaged-answer", "P1-01", "B", "answer"),
    replyTo: question.id,
  };
  b.messages.push(question, answer);
  const s = state();
  const resumed = must(
    evaluateOrchestration(b, s, config, now).work.find(
      (work) => work.lane === "B",
    ),
  );
  remember(s, resumed, { finalState: "working", waitingForEvent: false });
  must(must(must(b.tasks[0]).live).status).state = "working";
  expect(
    evaluateOrchestration(b, s, config, now).work.some(
      (work) => work.lane === "B",
    ),
  ).toBe(true);
  must(must(must(b.tasks[0]).live).status).state = "blocked";
  answer.assignmentId = "stale-assignment";
  expect(
    evaluateOrchestration(b, state(), config, now).work.some(
      (work) => work.lane === "B",
    ),
  ).toBe(false);
});
it("does not reserve coordinator capacity while the coordinator lane is held", () => {
  const b = board([task("P1-01", "B"), task("P1-02", "C")]);
  const capped = { ...config, maxParallel: 2 };
  const reserved = evaluateOrchestration(b, state(), capped, now).work.filter(
    (w) => w.lane === "B" || w.lane === "C",
  );
  expect(reserved.length).toBeLessThan(2);
  const s = state();
  s.held = ["coordinator"];
  const held = evaluateOrchestration(b, s, capped, now).work.map((w) => w.lane);
  expect(held.sort()).toEqual(["B", "C"]);
});
it("treats a malformed worker-written commit as absent instead of faulting scheduling", () => {
  const t = task("P1-01", "B", "ready");
  (t.live.status as { commit: unknown }).commit = { sha: 1 };
  expect(() =>
    evaluateOrchestration(board([t]), state(), config, now),
  ).not.toThrow();
});
it("isolates a task with invalid scheduling metadata while other tasks keep scheduling", () => {
  for (const bad of [
    { version: 2 },
    { version: 1, priority: "x", dependsOn: [], reviewOf: null },
    { version: 1, priority: "normal", dependsOn: "nope", reviewOf: null },
  ]) {
    const b = board([task("P1-01"), task("P1-02", "C")]);
    must(must(b.tasks[0]).live).scheduling = bad as never;
    const r = evaluateOrchestration(b, state(), config, now);
    expect(r.invalidSchedulingTaskIds).toEqual(["P1-01"]);
    expect(r.work.some((w) => w.lane === "B")).toBe(false);
    expect(r.work.some((w) => w.lane === "C")).toBe(true);
    expect(r.queue.queue.find((q) => q.taskId === "P1-01")?.reason).toBe(
      "INVALID_SCHEDULING_METADATA",
    );
  }
});

it("is not made due by a note for another task, which its run would not deliver", () => {
  const b = board([task("P1-01", "B", "ready"), task("P1-02")]);
  const s = state();
  remember(
    s,
    must(
      evaluateOrchestration(b, s, config, now).work.find((w) => w.lane === "B"),
    ),
    { waitingForEvent: true },
  );
  const due = (note?: string) => {
    s.notices = note ? { B: [note] } : {};
    return evaluateOrchestration(b, s, config, now).work.some(
      (w) => w.lane === "B" && w.task === "P1-02",
    );
  };
  expect(due()).toBe(false);
  expect(due(operatorNote("Synthetic", "P1-01"))).toBe(false);
  expect(due(operatorNote("Synthetic", "P1-02"))).toBe(true);
  expect(due(operatorNote("Synthetic"))).toBe(true);
  // Untagged text that merely looks like a tag is still an untagged note.
  expect(due(operatorNote("[task:P1-01] typed by hand"))).toBe(true);
});
it("shows a review of a task outside the allowlist as unauthorized instead of hiding it", () => {
  const b = board([task("P9-99", "B", "ready")]);
  const request = message("hidden-review", "P9-99", "reviewer");
  b.messages.push(request);
  b.unanswered.push(request);
  const result = evaluateOrchestration(b, state(), config, now);
  expect(result.work.some((w) => w.lane === "reviewer")).toBe(false);
  expect(
    result.queue.queue.find((row) => row.lane === "reviewer"),
  ).toMatchObject({ status: "blocked", reason: "UNAUTHORIZED" });
});
it("does not wait on a question the lane asked under an assignment that was released", () => {
  const b = board([task("P1-01", "B", "working")]);
  const s = state();
  remember(
    s,
    must(
      evaluateOrchestration(b, s, config, now).work.find((w) => w.lane === "B"),
    ),
    { finalState: "working", waitingForEvent: false },
  );
  const runs = (assignmentId?: string) => {
    b.unanswered = [
      {
        ...message("asked", "P1-01", "coordinator", "question"),
        from: "B",
        assignmentId,
      } as Board["unanswered"][number],
    ];
    return evaluateOrchestration(b, s, config, now).work.some(
      (w) => w.lane === "B",
    );
  };
  expect(runs("released-assignment")).toBe(true);
  expect(runs(new Date(now - 100000).toISOString())).toBe(false);
  expect(runs()).toBe(false);
});
it("frees a lane from a paused run once its task moved to another lane, but not on reassignment to itself", () => {
  const s = state();
  const first = must(
    evaluateOrchestration(board([task("P1-01")]), s, config, now).work.find(
      (w) => w.lane === "B",
    ),
  );
  remember(s, first, { status: "paused" });
  const reasons = (owner: string) => {
    const moved = task("P1-01", owner);
    Object.assign(moved.live.assignment, { id: "second-assignment" });
    const { queue } = evaluateOrchestration(
      board([moved, task("P1-02", "B", "working")]),
      s,
      config,
      now,
    ).queue;
    return Object.fromEntries(queue.map((q) => [q.taskId, q.reason]));
  };
  expect(reasons("C")).toMatchObject({
    "P1-01": "SELECTED",
    "P1-02": "SELECTED",
  });
  expect(reasons("B")["P1-02"]).toBe("FAILURE_PAUSED");
});
it("keeps a reviewer paused for a task that it reviews and never owns", () => {
  const b = board([task("P1-01", "B", "ready")]);
  const review = message("review", "P1-01", "reviewer");
  b.messages.push(review);
  b.unanswered.push(review);
  const s = state();
  const work = must(
    evaluateOrchestration(b, s, config, now).work.find(
      (w) => w.lane === "reviewer",
    ),
  );
  remember(s, { ...work, key: "reviewer:earlier" }, { status: "paused" });
  expect(
    evaluateOrchestration(b, s, config, now).queue.queue.find(
      (q) => q.lane === "reviewer",
    )?.reason,
  ).toBe("FAILURE_PAUSED");
});
it("isolates a task with a malformed reported state while other tasks keep scheduling", () => {
  // "accepted" in a status is a claim that only the coordinator's record can make.
  for (const bad of ["done", "accepted", 7, { state: "ready" }]) {
    const broken = task("P1-01", "B", "working");
    must(broken.live.status).state = bad as string;
    const dependent = task("P1-02", "C");
    Object.assign(dependent.live, {
      scheduling: {
        version: 1,
        priority: "normal",
        dependsOn: [{ taskId: "P1-01", require: "accepted", commit: null }],
        reviewOf: null,
        enqueuedAt: now - 1000,
        updatedBy: "coordinator",
      },
    });
    const r = evaluateOrchestration(
      board([broken, dependent, task("P1-03", "D")]),
      state(),
      {
        ...config,
        lanes: { ...config.lanes, D: { enabled: true } },
      },
      now,
    );
    expect(r.invalidSchedulingTaskIds).toEqual(["P1-01"]);
    expect(
      Object.fromEntries(r.queue.queue.map((q) => [q.taskId, q.reason])),
    ).toMatchObject({
      "P1-01": "INVALID_TASK_STATUS",
      "P1-02": "DEPENDENCY_WAITING",
      "P1-03": "SELECTED",
    });
  }
});
it("treats a malformed accepted commit as absent instead of faulting scheduling", () => {
  const accepted = task("P1-01");
  Object.assign(accepted.live, { accepted: { commit: { sha: 1 } } });
  const next = task("P1-02", "C");
  Object.assign(next.live, {
    scheduling: {
      version: 1,
      priority: "normal",
      dependsOn: [
        { taskId: "P1-01", require: "accepted", commit: "a".repeat(40) },
      ],
      reviewOf: null,
      enqueuedAt: now - 1000,
      updatedBy: "coordinator",
    },
  });
  const r = evaluateOrchestration(
    board([accepted, next]),
    state(),
    config,
    now,
  );
  expect(r.queue.queue.find((q) => q.taskId === "P1-02")?.reason).toBe(
    "DEPENDENCY_WAITING",
  );
});
it("runs the coordinator before urgent tasks when there is a single slot", () => {
  const urgent = task("P1-01");
  Object.assign(urgent.live, {
    scheduling: {
      version: 1,
      priority: "urgent-operational",
      dependsOn: [],
      reviewOf: null,
      enqueuedAt: now - 90000,
      updatedBy: "coordinator",
    },
  });
  const b = board([urgent, task("P1-02", "C", "ready")]);
  expect(
    evaluateOrchestration(
      b,
      state(),
      { ...config, maxParallel: 1 },
      now,
    ).work.map((w) => w.lane),
  ).toEqual(["coordinator"]);
});

/** A no-tools review of P1-01 whose findings the operator took over. */
const takenOverReview = () => {
  const b = board([task("P1-01", "B", "ready"), task("P1-02", "C", "ready")]);
  const request = message("review", "P1-01", "reviewer");
  b.messages.push(request);
  b.unanswered.push(request);
  const s = state();
  const review = () =>
    evaluateOrchestration(b, s, config, now).work.filter(
      (w) => w.lane === "reviewer",
    );
  const runId = "1794100000001-00000000-0000-4000-8000-000000000001";
  remember(s, must(review()[0]), {
    runId,
    seen: ["review:review"],
    seenMessagesThrough: request.at,
    seenMessagesAtBoundary: ["review"],
    waitingForEvent: true,
    takenOver: { requestId: "review", runId },
  });
  const send = (id: string, extra: Record<string, unknown> = {}) => {
    const m = {
      ...message(id, "P1-01", "reviewer", "question"),
      reviewCommit: undefined,
      at: new Date(now - 5000).toISOString(),
      ...extra,
    } as unknown as Board["messages"][number];
    b.messages.push(m);
    if (["question", "request"].includes(m.kind)) b.unanswered.push(m);
  };
  return { b, s, review, send };
};
it("does not run a review again whose findings the operator took over", () => {
  const { b, s, review } = takenOverReview();
  expect(review()).toEqual([]);
  // As a restart reads it back.
  const restarted = JSON.parse(JSON.stringify(s)) as State;
  expect(validState(restarted)).toBe(true);
  // A new session epoch gives the review another record key.
  const epoch = {
    ...config,
    lanes: { ...config.lanes, reviewer: { enabled: true, sessionEpoch: "e2" } },
  };
  for (const value of [config, epoch])
    expect(
      evaluateOrchestration(b, restarted, value, now + 60000).work.filter(
        (w) => w.lane === "reviewer",
      ),
    ).toEqual([]);
});
it("starts a taken-over review again for a nudge or a message about it, not for a broadcast", () => {
  const nudged = takenOverReview();
  nudged.s.notices = { reviewer: [operatorNote("again", "P1-01")] };
  expect(nudged.review()).toHaveLength(1);
  const replied = takenOverReview();
  replied.send("follow-up", { replyTo: "review" });
  expect(replied.review()[0]?.events).toContain("message:follow-up");
  const direct = takenOverReview();
  direct.send("direct");
  expect(direct.review()).toHaveLength(1);
  const broadcast = takenOverReview();
  broadcast.send("broadcast", { to: "all" });
  expect(broadcast.review()).toEqual([]);
});
it("gives a new review request its run and its note, not the taken-over one", () => {
  const { s, review, send } = takenOverReview();
  send("second", { kind: "request", reviewCommit: "b".repeat(40) });
  s.notices = { reviewer: ["for whoever runs next"] };
  expect(review().map((w) => w.key)).toEqual(["reviewer:second"]);
  // Once the second one has run, the first stays served.
  delete s.notices.reviewer;
  remember(s, must(review()[0]), {
    waitingForEvent: true,
    runId: "x",
    takenOver: { requestId: "second", runId: "x" },
  });
  expect(review()).toEqual([]);
});
it("no longer counts a taken-over request as something the coordinator waits for", () => {
  const { b, s } = takenOverReview();
  const coordinator = () =>
    evaluateOrchestration(b, s, config, now).work.find(
      (w) => w.lane === "coordinator",
    );
  remember(s, must(coordinator()), { finalState: "working" });
  expect(coordinator()).toBeDefined();
  // The same request while a later run of the review is the latest.
  must(s.records["reviewer:review"]).runId = "later";
  expect(coordinator()).toBeUndefined();
});
