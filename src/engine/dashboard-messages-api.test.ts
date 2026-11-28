import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverProject } from "../project.ts";
import { encodeCursor } from "./dashboard/message-window.ts";
import { createDashboard, newSessionToken } from "./dashboard.ts";

// A synthetic board written straight into the store (independently of the
// code under test) and read back over HTTP.
const root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-msgapi-")));
const token = newSessionToken();
const auth = { "x-crewplane-session": token };
const t0 = Date.parse("2026-01-01T00:00:00Z");
const BULK = 30000;
let url = "";
let server: ReturnType<typeof createDashboard>;
let dir = "";
const ids: string[] = [];
// biome-ignore lint/suspicious/noExplicitAny: tests probe arbitrary response shapes.
type Body = any;
const get = async (path: string, headers: Record<string, string> = auth) => {
  const response = await fetch(`${url}${path}`, { headers });
  const raw = await response.text();
  let body: Body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    // not JSON
  }
  return { status: response.status, body, raw };
};
const write = (message: Record<string, unknown>) =>
  writeFileSync(
    join(dir, `${message.id}.json`),
    JSON.stringify({ schemaVersion: 1, ...message }),
  );

beforeAll(async () => {
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".");
  git("commit", "-qm", "test: fixture");
  const store = discoverProject(root).store;
  dir = join(store, "messages");
  mkdirSync(dir, { recursive: true });
  // Message 0 is a question that stays open; 1 answers a different one.
  for (let i = 0; i < BULK; i++) {
    const id = randomUUID();
    ids.push(id);
    const open = i === 0;
    write({
      id,
      at: new Date(t0 + i * 1000).toISOString(),
      from: i % 2 ? "captain" : "mate",
      to: "all",
      kind: open ? "question" : "update",
      task: i % 3 === 0 ? "P1-01" : null,
      replyTo: null,
      text: open
        ? "<img src=x onerror=alert(1)> open question"
        : `bulk ${i} ${"y".repeat(300)}`,
    });
  }
  // A thread of three whose root is old.
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  write({
    id: a,
    at: new Date(t0 + 5).toISOString(),
    from: "mate",
    to: "captain",
    kind: "request",
    task: "P1-02",
    replyTo: null,
    text: "old request",
  });
  write({
    id: b,
    at: new Date(t0 + 6).toISOString(),
    from: "captain",
    to: "mate",
    kind: "answer",
    task: "P1-02",
    replyTo: a,
    text: "answer",
  });
  write({
    id: c,
    at: new Date(t0 + 7).toISOString(),
    from: "mate",
    to: "captain",
    kind: "update",
    task: "P1-02",
    replyTo: b,
    text: "follow up",
  });
  ids.push(a, b, c);
  server = createDashboard(root, { session: { token } });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120000);
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

describe("snapshot on a 30,000 message board", () => {
  it("stays small, bounded and exact", async () => {
    const started = Date.now();
    const { status, raw, body } = await get("/api/snapshot");
    const ms = Date.now() - started;
    expect(status).toBe(200);
    const total = BULK + 3;
    expect(raw.length).toBeLessThan(1024 * 1024);
    expect(body.messagesTotal).toBe(total);
    expect(body.messagesTruncated).toBe(true);
    expect(body.messagesIncluded).toBe(body.messages.length);
    expect(body.messages.length).toBeLessThan(1500);
    expect(body.messageCounts.total).toBe(total);
    expect(body.messageCounts.byKind).toEqual({
      update: BULK - 1 + 1,
      question: 1,
      request: 1,
      answer: 1,
    });
    // The open question and the open request are never hidden, and the
    // request is open because nothing answers it by `replyTo`... except b.
    expect(body.messageCounts.unanswered).toBe(body.unanswered.length);
    expect(body.unanswered.map((m: { text: string }) => m.text)).toContain(
      "<img src=x onerror=alert(1)> open question",
    );
    expect(body.messageCounts.openQuestions).toBe(1);
    expect(body.messageCounts.byTask["P1-01"]).toBe(BULK / 3);
    console.info(
      `[measure] snapshot ${raw.length} bytes, ${body.messages.length} messages, ${ms} ms (30k board)`,
    );
  }, 60000);
});

describe("GET /api/messages", () => {
  it("needs the session, a loopback Host and GET", async () => {
    expect((await get("/api/messages", {})).status).toBe(401);
    expect(
      (await get("/api/messages", { "x-crewplane-session": "no" })).status,
    ).toBe(401);
    expect(
      (await get("/api/messages", { ...auth, origin: "http://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${url}/api/messages`, { method: "POST", headers: auth }))
        .status,
    ).toBe(405);
  });

  it("pages the whole board newest first, 50 by default", async () => {
    const first = await get("/api/messages");
    expect(first.status).toBe(200);
    expect(first.body.messages).toHaveLength(50);
    expect(first.body.total).toBe(BULK + 3);
    expect(first.body.hasMore).toBe(true);
    expect(Object.keys(first.body.messages[0]).sort()).toEqual(
      ["at", "from", "id", "kind", "replyTo", "task", "text", "to"].sort(),
    );
    const ats = first.body.messages.map((m: { at: string }) => m.at);
    expect(ats).toEqual([...ats].sort().reverse());
    // Walk all of it in pages of 100: no gaps, no repeats.
    const seen: string[] = [];
    let cursor: string | null = null;
    const started = Date.now();
    let requests = 0;
    do {
      const page: { body: Body } = await get(
        `/api/messages?limit=100${cursor ? `&before=${cursor}` : ""}`,
      );
      requests += 1;
      expect(page.body.messages.length).toBeLessThanOrEqual(100);
      seen.push(...page.body.messages.map((m: { id: string }) => m.id));
      cursor = page.body.nextCursor;
    } while (cursor);
    const ms = Date.now() - started;
    expect(new Set(seen).size).toBe(BULK + 3);
    expect(seen.length).toBe(BULK + 3);
    expect(requests).toBe(Math.ceil((BULK + 3) / 100));
    console.info(
      `[measure] ${requests} paged requests in ${ms} ms (${Math.round(ms / requests)} ms each, cached list)`,
    );
  }, 60000);

  it("reads the store once, then serves pages from the cache", async () => {
    const fresh = createDashboard(root, {
      session: { token },
      messages: { settleMs: 0 },
    });
    await new Promise<void>((done) => fresh.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(fresh.address() as AddressInfo).port}`;
    try {
      const time = async () => {
        const started = performance.now();
        const response = await fetch(`${base}/api/messages?limit=100`, {
          headers: auth,
        });
        await response.text();
        return performance.now() - started;
      };
      const cold = await time();
      const warm: number[] = [];
      for (let i = 0; i < 5; i++) warm.push(await time());
      console.info(
        `[measure] /api/messages cold ${Math.round(cold)} ms, warm ${warm.map((n) => Math.round(n)).join("/")} ms (30k board)`,
      );
      expect(Math.max(...warm)).toBeLessThan(500);
      // A new message invalidates the cached list at once.
      const id = randomUUID();
      write({
        id,
        at: new Date(t0 + 99_000_000).toISOString(),
        from: "mate",
        to: "all",
        kind: "update",
        task: null,
        replyTo: null,
        text: "arrived later",
      });
      const page = await (
        await fetch(`${base}/api/messages?limit=1`, { headers: auth })
      ).json();
      expect(page.messages[0].id).toBe(id);
      expect(page.total).toBe(BULK + 4);
      rmSync(join(dir, `${id}.json`));
    } finally {
      await new Promise<void>((done) => fresh.close(() => done()));
    }
  }, 60000);

  it("filters by task and agent with exact totals", async () => {
    const { body } = await get("/api/messages?task=P1-02&limit=2");
    expect(body.total).toBe(3);
    expect(body.messages.map((m: { text: string }) => m.text)).toEqual([
      "follow up",
      "answer",
    ]);
    expect(body.hasMore).toBe(true);
    const next = await get(
      `/api/messages?task=P1-02&before=${body.nextCursor}`,
    );
    expect(next.body.messages.map((m: { text: string }) => m.text)).toEqual([
      "old request",
    ]);
    expect(next.body.hasMore).toBe(false);
    expect(next.body.nextCursor).toBeNull();
    const agent = await get("/api/messages?agent=captain&limit=1");
    expect(agent.body.total).toBeGreaterThan(14000);
  });

  it("returns a whole thread for any member, 404 for an unknown one", async () => {
    const [, , , a, b, c] = [0, 0, 0, ...ids.slice(-3)];
    for (const id of [a, b, c]) {
      const { status, body } = await get(`/api/messages?thread=${id}`);
      expect(status).toBe(200);
      expect(body.messages.map((m: { text: string }) => m.text)).toEqual([
        "old request",
        "answer",
        "follow up",
      ]);
      expect(body).toMatchObject({
        total: 3,
        hasMore: false,
        nextCursor: null,
      });
    }
    const missing = await get(`/api/messages?thread=${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.raw).not.toContain("thread=");
  });

  it("rejects malformed, hostile and over-long parameters with 400, never echoed", async () => {
    const hostile = [
      "limit=0",
      "limit=101",
      "limit=1e2",
      "limit=%3Cscript%3E",
      "before=%3Cscript%3Ealert(1)%3C/script%3E",
      "before=AAAA",
      `before=${encodeCursor({ at: "garbage", id: randomUUID() })}`,
      `before=${"A".repeat(5000)}`,
      "thread=%3Cscript%3E",
      "thread=../../../etc/passwd",
      "thread=%00",
      "task=%3Cimg%20src=x%3E",
      "task=../x",
      "agent=%3Cb%3E",
      "agent=a&agent=b",
      "nope=1",
      `thread=${randomUUID()}&task=P1-01`,
      `x=${"y".repeat(2000)}`,
    ];
    for (const query of hostile) {
      const { status, raw } = await get(`/api/messages?${query}`);
      expect(status, query).toBe(400);
      expect(raw).toBe('{"error":"Invalid messages request"}');
    }
  });

  it("answers a project with no messages directory entries as an empty page", async () => {
    const empty = realpathSync(
      mkdtempSync(join(tmpdir(), "crewplane-msgapi-empty-")),
    );
    try {
      writeFileSync(join(empty, ".gitignore"), ".crewplane-state/\n");
      for (const args of [
        ["init", "-q", "--initial-branch=main"],
        ["config", "user.name", "Synthetic"],
        ["config", "user.email", "synthetic@example.invalid"],
        ["add", "."],
        ["commit", "-qm", "test: fixture"],
      ])
        execFileSync("git", args, { cwd: empty, stdio: "pipe" });
      const other = createDashboard(empty, { session: { token } });
      await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
      try {
        const base = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
        const page = await (
          await fetch(`${base}/api/messages`, { headers: auth })
        ).json();
        expect(page).toEqual({
          messages: [],
          nextCursor: null,
          hasMore: false,
          total: 0,
        });
      } finally {
        await new Promise<void>((done) => other.close(() => done()));
      }
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("skips symlinked and malformed message files instead of following them", async () => {
    const secret = join(root, "outside.json");
    writeFileSync(
      secret,
      JSON.stringify({
        id: randomUUID(),
        at: "2030-01-01T00:00:00Z",
        text: "LEAK",
        from: "x",
        to: "y",
        kind: "update",
      }),
    );
    const link = join(dir, `${randomUUID()}.json`);
    symlinkSync(secret, link);
    writeFileSync(join(dir, `${randomUUID()}.json`), "{not json");
    const fresh = createDashboard(root, {
      session: { token },
      messages: { settleMs: 0 },
    });
    await new Promise<void>((done) => fresh.listen(0, "127.0.0.1", done));
    try {
      const base = `http://127.0.0.1:${(fresh.address() as AddressInfo).port}`;
      const text = await (
        await fetch(`${base}/api/messages?limit=100`, { headers: auth })
      ).text();
      expect(text).not.toContain("LEAK");
      expect(JSON.parse(text).total).toBe(BULK + 3);
    } finally {
      await new Promise<void>((done) => fresh.close(() => done()));
      rmSync(link);
    }
  }, 60000);
});
