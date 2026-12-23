import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  atSecond,
  type Fixture,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "../../tests/support/message-fixture.ts";
import { snapshot } from "../board.ts";
import type { Config, State } from "../contracts.ts";
import { controlDirectory, ensureControlDirectory } from "../control.ts";
import { discoverProject } from "../project.ts";
import {
  createDashboard,
  dashboardView,
  newSessionToken,
} from "./dashboard.ts";
import { evaluateOrchestration } from "./orchestration.ts";

// What core reads but the dashboard does not (links, files over 1 MiB,
// misnamed files, malformed records) must be COUNTED and, when it is an open
// question or request the supervisor acts on, surfaced. Boards are real files
// in a temporary repository; expected numbers are written out from the
// records, independently of the code under test.
const roots: string[] = [];
const servers: ReturnType<typeof createDashboard>[] = [];
afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  await Promise.all(roots.map(removeTree));
}, 120000);

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const record = (n: number, over: Record<string, unknown> = {}): Fixture => ({
  id: uuid(n),
  at: atSecond(n),
  from: "mate",
  to: "captain",
  kind: "question",
  task: null,
  replyTo: null,
  text: `t${n}`,
  ...over,
});
async function project(prefix: string) {
  const root = makeProject(prefix);
  roots.push(root);
  const dir = join(discoverProject(root).store, "messages");
  mkdirSync(dir, { recursive: true });
  return { root, dir };
}
/** A message stored as a link to a real file elsewhere. */
function linked(root: string, dir: string, rec: Fixture) {
  const target = join(root, `elsewhere-${rec.id}.json`);
  writeFileSync(target, JSON.stringify({ schemaVersion: 1, ...rec }));
  symlinkSync(target, join(dir, `${rec.id}.json`));
}
function raw(dir: string, name: string, rec: unknown) {
  writeFileSync(
    join(dir, name),
    JSON.stringify({ schemaVersion: 1, ...(rec as object) }),
  );
}
const big = (bytes: number) => "Q".repeat(bytes);

async function serve(root: string) {
  const token = newSessionToken();
  const server = createDashboard(root, {
    session: { token },
    messages: { settleMs: 0 },
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => {
    const response = await fetch(`${url}${path}`, {
      headers: { "x-crewplane-session": token },
    });
    const text = await response.text();
    // biome-ignore lint/suspicious/noExplicitAny: tests probe arbitrary response shapes.
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: response.status, body, text };
  };
  return { get };
}

const now = Date.parse("2026-01-02T00:00:00Z");
const reviewBoard = async (root: string) => {
  const board = await snapshot(root);
  board.tasks.push({
    id: "P1-01",
    state: "review",
    live: {
      task: "P1-01",
      assignment: {
        owner: "B",
        baseCommit: "a".repeat(40),
        at: new Date(now - 1e7).toISOString(),
        text: "f",
      },
      claim: null,
      status: {
        state: "ready",
        commit: "b".repeat(40),
        at: new Date(now - 5e6).toISOString(),
        text: "f",
      },
      accepted: null,
    },
  } as never);
  return board;
};
const config = (root: string): Config =>
  ({
    version: 1,
    root,
    binary: "x",
    allowedTasks: ["P1-01"],
    maxParallel: 4,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date(now).toISOString(),
    lanes: {
      coordinator: { enabled: true },
      reviewer: { enabled: true },
      B: { enabled: true },
    },
    reviewers: ["reviewer"],
  }) as unknown as Config;
const state = (): State =>
  ({
    version: 1,
    running: true,
    pid: 1,
    checkedAt: new Date(now).toISOString(),
    draining: false,
    held: [],
    commands: [],
    records: {},
    notices: {},
  }) as unknown as State;

describe("open questions and requests the dashboard cannot read are surfaced", () => {
  it("a review request stored as a link: core starts the reviewer, the dashboard says so", async () => {
    const { root, dir } = await project("crewplane-unread-review-");
    linked(
      root,
      dir,
      record(10, {
        from: "coordinator",
        to: "reviewer",
        kind: "request",
        task: "P1-01",
        reviewCommit: "b".repeat(40),
        text: "Review exactly this commit",
      }),
    );
    const work = evaluateOrchestration(
      (await reviewBoard(root)) as never,
      state(),
      config(root),
      now,
    ).work.filter((w) => w.lane === "reviewer");
    // Core acts on it ...
    expect(work.map((w) => w.key)).toEqual([`reviewer:${uuid(10)}`]);
    // ... and the dashboard no longer shows 0 open with nothing to explain it.
    const view = await dashboardView(root);
    expect(view.unanswered).toHaveLength(0);
    expect(view.messageCounts.unanswered).toBe(0);
    expect(view.messagesTotal).toBe(0);
    expect(view.messagesInvalid).toBe(0);
    expect(view.messagesUnreadable).toBe(1);
    expect(view.messagesUnreadableOpen).toBe(1);
    expect(view.messagesUnreadableOpenIds).toEqual([uuid(10)]);
  });

  it("an open question as a link and as a 2 MiB file: counts are exact and carry no text", async () => {
    const { root, dir } = await project("crewplane-unread-open-");
    await writeMessageFiles(dir, [
      record(1, { text: "normal open question" }),
      record(2, { kind: "update", text: "an update" }),
    ]);
    linked(root, dir, record(3, { text: "SECRET link text" }));
    raw(dir, `${uuid(4)}.json`, record(4, { text: big(2 * 1024 * 1024) }));
    // A link to an answer-less request, and an unreadable plain update.
    linked(root, dir, record(5, { kind: "request", text: "SECRET request" }));
    linked(root, dir, record(6, { kind: "update", text: "SECRET update" }));
    const view = await dashboardView(root);
    expect(view.messagesTotal).toBe(2);
    expect(view.messageCounts.total).toBe(2);
    expect(view.messageCounts.unanswered).toBe(1);
    expect(view.unanswered.map((m) => m.id)).toEqual([uuid(1)]);
    expect(view.messagesInvalid).toBe(0);
    expect(view.messagesUnreadable).toBe(4);
    expect(view.messagesUnreadableOpen).toBe(3);
    expect(view.messagesUnreadableOpenIds).toEqual([uuid(3), uuid(4), uuid(5)]);
    expect(JSON.stringify(view)).not.toContain("SECRET");
    // The same counts reach the browser over HTTP.
    const api = await serve(root);
    const body = (await api.get("/api/snapshot")).body;
    expect(body.messagesUnreadable).toBe(4);
    expect(body.messagesUnreadableOpen).toBe(3);
  });

  it("a malformed open record counts as left out and open, but only a UUID is ever named", async () => {
    const { root, dir } = await project("crewplane-unread-hostile-");
    // Core lists a question whose id is markup; its file name is a plain UUID.
    raw(
      dir,
      `${uuid(1)}.json`,
      record(1, { id: '<img src=x onerror="alert(1)">' }),
    );
    raw(dir, `${uuid(2)}.json`, record(2, { at: "later today" }));
    // Names that are not messages for anyone (core's reader and the dashboard's agree).
    raw(dir, "<img src=x onerror=alert(1)>.json", record(3));
    raw(dir, "not-a-message.json", record(4));
    const view = await dashboardView(root);
    expect(view.messagesInvalid).toBe(2);
    expect(view.messagesUnreadable).toBe(0);
    expect(view.messagesUnreadableOpen).toBe(2);
    // The markup id is counted, never named; the other is named.
    expect(view.messagesUnreadableOpenIds).toEqual([uuid(2)]);
    const text = JSON.stringify(view);
    expect(text).not.toContain("<img");
    expect(text).not.toContain("onerror");
    expect(text).not.toContain("alert(1)");
  });

  it("an answer stored as a link still answers the question, for core, the snapshot and the open filter", async () => {
    const { root, dir } = await project("crewplane-unread-answer-");
    await writeMessageFiles(dir, [
      record(1, { text: "answered by a link" }),
      record(2, { text: "answered by a 2 MiB file" }),
      record(3, { text: "still open" }),
    ]);
    linked(
      root,
      dir,
      record(11, {
        kind: "answer",
        from: "captain",
        to: "mate",
        replyTo: uuid(1),
      }),
    );
    raw(
      dir,
      `${uuid(12)}.json`,
      record(12, {
        kind: "answer",
        replyTo: uuid(2),
        text: big(2 * 1024 * 1024),
      }),
    );
    const core = await snapshot(root);
    expect(core.unanswered.map((m: { id: string }) => m.id)).toEqual([uuid(3)]);
    const view = await dashboardView(root);
    expect(view.unanswered.map((m) => m.id)).toEqual([uuid(3)]);
    expect(view.messageCounts.unanswered).toBe(1);
    expect(view.messagesUnreadable).toBe(2);
    expect(view.messagesUnreadableOpen).toBe(0);
    // The paging API agrees with core about what is open.
    const api = await serve(root);
    const open = await api.get("/api/messages?open=1&limit=100");
    expect(open.status).toBe(200);
    expect(open.body.messages.map((m: { id: string }) => m.id)).toEqual([
      uuid(3),
    ]);
    expect(open.body.total).toBe(1);
  });
});

describe("the snapshot and the paging API follow one rule", () => {
  it("a 3-byte-character file over 1 MiB, a pretty-printed one over 1 MiB and a misnamed one", async () => {
    const { root, dir } = await project("crewplane-unread-rule-");
    // 1.2 MB on disk but only 400,000 UTF-16 units.
    raw(dir, `${uuid(1)}.json`, record(1, { text: "€".repeat(400000) }));
    // Pretty-printed: more than 1 MiB of file around 900,000 characters.
    writeFileSync(
      join(dir, `${uuid(2)}.json`),
      JSON.stringify(record(2, { text: "x".repeat(900000) }), null, 1).replace(
        /,/g,
        `,\n${" ".repeat(200000)}`,
      ),
    );
    // File name 3, record id 9.
    raw(dir, `${uuid(3)}.json`, record(9));
    raw(dir, `${uuid(4)}.json`, record(4));
    const view = await dashboardView(root);
    const api = await serve(root);
    const page = await api.get("/api/messages?limit=100");
    expect(page.status).toBe(200);
    // Both say: only message 4 is readable.
    expect(view.messagesTotal).toBe(1);
    expect(view.messages.map((m) => m.id)).toEqual([uuid(4)]);
    expect(page.body.total).toBe(1);
    expect(page.body.messages.map((m: { id: string }) => m.id)).toEqual([
      uuid(4),
    ]);
    expect(view.messagesUnreadable).toBe(3);
    expect(view.messagesInvalid).toBe(0);
    // None of the three can be fetched by id.
    for (const n of [1, 2, 3, 9])
      expect((await api.get(`/api/messages?id=${uuid(n)}`)).status).toBe(404);
    expect((await api.get(`/api/messages?id=${uuid(4)}`)).status).toBe(200);
    // And the open filter of the API lists what the snapshot lists.
    const open = await api.get("/api/messages?open=1&limit=100");
    expect(open.body.total).toBe(view.messageCounts.unanswered);
  });
});

describe("records that must not break the snapshot's views", () => {
  it("draws the graphs although a message has no sender or recipient", async () => {
    const { root, dir } = await project("crewplane-graph-partial-");
    raw(dir, `${uuid(1)}.json`, record(1));
    raw(dir, `${uuid(2)}.json`, record(2, { to: undefined }));
    raw(dir, `${uuid(3)}.json`, record(3, { from: "", task: "" }));
    raw(dir, `${uuid(4)}.json`, record(4, { task: "", replyTo: "" }));
    const view = await dashboardView(root);
    expect(view.graphCoverage.state).toBe("available");
    expect(view.graphCoverage.messagesIncluded).toBe(2);
    // They are still messages: listed and counted as before.
    expect(view.messagesTotal).toBe(4);
    expect(view.messagesInvalid).toBe(0);
  });

  it("marks a decision on an accepted task that has no card as accepted", async () => {
    const { root } = await project("crewplane-decision-nocard-");
    const task = join(discoverProject(root).store, "tasks", "CP-9");
    mkdirSync(task, { recursive: true });
    writeFileSync(
      join(task, "assignment.json"),
      JSON.stringify({ owner: "builder" }),
    );
    writeFileSync(
      join(task, "accepted.json"),
      JSON.stringify({ commit: "a".repeat(40) }),
    );
    const control = controlDirectory(root);
    await ensureControlDirectory(control);
    writeFileSync(
      join(control, "state.json"),
      JSON.stringify({
        records: {
          "builder:CP-9": {
            lane: "builder",
            task: "CP-9",
            status: "paused",
            pauseKind: "decision",
            pauseId: uuid(5),
            summary: "May I?",
          },
        },
      }),
      { mode: 0o600 },
    );
    const view = await dashboardView(root);
    expect(view.decisions).toEqual([
      expect.objectContaining({ task: "CP-9", accepted: true }),
    ]);
  });
});
