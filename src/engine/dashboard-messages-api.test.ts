import { randomUUID } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  atSecond,
  type Fixture,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "../../tests/support/message-fixture.ts";
import { discoverProject } from "../project.ts";
import type { MessageFs } from "./dashboard/message-store.ts";
import { encodeCursor } from "./dashboard/message-window.ts";
import { createDashboard, newSessionToken } from "./dashboard.ts";

// Synthetic boards written straight into the store (independently of the code
// under test) and read back over HTTP. One 30,000 message board is built once
// for the exact-count claims; everything that needs a custom reader (injected
// file system, failures) runs on a small board so the file stays quick on a
// loaded machine.
const token = newSessionToken();
const auth = { "x-crewplane-session": token };
const BULK = 30000;
const hookTimeout = 240000;
const servers: ReturnType<typeof createDashboard>[] = [];
const roots: string[] = [];
// biome-ignore lint/suspicious/noExplicitAny: tests probe arbitrary response shapes.
type Body = any;

async function serve(
  root: string,
  messages?: NonNullable<Parameters<typeof createDashboard>[1]>["messages"],
) {
  const server = createDashboard(root, {
    session: { token },
    ...(messages ? { messages } : {}),
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, headers: Record<string, string> = auth) => {
    const response = await fetch(`${url}${path}`, { headers });
    const raw = await response.text();
    let body: Body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      // not JSON
    }
    return { status: response.status, body, raw, headers: response.headers };
  };
  return { server, url, get };
}
async function project(prefix: string) {
  const root = makeProject(prefix);
  roots.push(root);
  const dir = join(discoverProject(root).store, "messages");
  mkdirSync(dir, { recursive: true });
  return { root, dir };
}
const base = (n: number, over: Record<string, unknown> = {}): Fixture => ({
  id: randomUUID(),
  at: atSecond(n),
  from: n % 2 ? "captain" : "mate",
  to: "all",
  kind: "update",
  task: null,
  replyTo: null,
  text: `m${n}`,
  ...over,
});

afterAll(async () => {
  // Keep-alive connections would hold close() open on a busy machine.
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  await Promise.all(roots.map(removeTree));
}, hookTimeout);

describe("30,000 message board", () => {
  let big: Awaited<ReturnType<typeof serve>>;
  const ids: string[] = [];
  beforeAll(async () => {
    const { root, dir } = await project("crewplane-msgapi-big-");
    const records: Fixture[] = [];
    for (let i = 0; i < BULK; i++) {
      const open = i === 0;
      const record = base(i, {
        kind: open ? "question" : "update",
        task: i % 3 === 0 ? "P1-01" : null,
        text: open
          ? "<img src=x onerror=alert(1)> open question"
          : `bulk ${i} ${"y".repeat(300)}`,
      });
      records.push(record);
    }
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    records.push(
      base(5, {
        id: a,
        from: "mate",
        to: "captain",
        kind: "request",
        task: "P1-02",
        text: "old request",
      }),
      base(6, {
        id: b,
        from: "captain",
        to: "mate",
        kind: "answer",
        task: "P1-02",
        replyTo: a,
        text: "answer",
      }),
      base(7, {
        id: c,
        from: "mate",
        to: "captain",
        task: "P1-02",
        replyTo: b,
        text: "follow up",
      }),
    );
    ids.push(a, b, c);
    await writeMessageFiles(dir, records);
    big = await serve(root);
  }, hookTimeout);

  it("snapshot stays small, bounded and exact", async () => {
    const started = Date.now();
    const { status, raw, body } = await big.get("/api/snapshot");
    const ms = Date.now() - started;
    expect(status).toBe(200);
    const total = BULK + 3;
    expect(raw.length).toBeLessThan(1024 * 1024);
    expect(body.messagesTotal).toBe(total);
    expect(body.messagesInvalid).toBe(0);
    expect(body.messagesTruncated).toBe(true);
    expect(body.messagesIncluded).toBe(body.messages.length);
    expect(body.messages.length).toBeLessThan(1500);
    expect(body.messageCounts.total).toBe(total);
    expect(body.messageCounts.byKind).toEqual({
      update: BULK,
      question: 1,
      request: 1,
      answer: 1,
    });
    expect(body.messageCounts.unanswered).toBe(body.unanswered.length);
    expect(body.unanswered.map((m: { text: string }) => m.text)).toContain(
      "<img src=x onerror=alert(1)> open question",
    );
    expect(body.messageCounts.openQuestions).toBe(1);
    expect(body.messageCounts.byTask["P1-01"]).toBe(BULK / 3);
    // The request is answered by the thread's answer: only the question
    // (message 0, on task P1-01) is open.
    expect(body.messageCounts.openByTask).toEqual({ "P1-01": 1 });
    // Odd bulk messages come from captain, even ones from mate; the thread
    // adds three to each; every bulk message goes to "all".
    expect(body.messageCounts.byAgent).toEqual({
      captain: BULK / 2 + 3,
      mate: BULK / 2 + 3,
      all: BULK,
    });
    console.info(
      `[measure] snapshot ${raw.length} bytes, ${body.messages.length} messages, ${ms} ms (30k board)`,
    );
  }, 60000);

  it("pages the whole board newest first, 50 by default, without gaps or repeats", async () => {
    const first = await big.get("/api/messages");
    expect(first.status).toBe(200);
    expect(first.body.messages).toHaveLength(50);
    expect(first.body.total).toBe(BULK + 3);
    expect(first.body.hasMore).toBe(true);
    expect(Object.keys(first.body.messages[0]).sort()).toEqual(
      ["at", "from", "id", "kind", "replyTo", "task", "text", "to"].sort(),
    );
    const ats = first.body.messages.map((m: { at: string }) => m.at);
    expect(ats).toEqual([...ats].sort().reverse());
    const seen: string[] = [];
    let cursor: string | null = null;
    const started = Date.now();
    let requests = 0;
    do {
      const page: { body: Body } = await big.get(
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
  }, 120000);

  it("filters by task and agent with exact totals", async () => {
    const { body } = await big.get("/api/messages?task=P1-02&limit=2");
    expect(body.total).toBe(3);
    expect(body.messages.map((m: { text: string }) => m.text)).toEqual([
      "follow up",
      "answer",
    ]);
    expect(body.hasMore).toBe(true);
    const next = await big.get(
      `/api/messages?task=P1-02&before=${body.nextCursor}`,
    );
    expect(next.body.messages.map((m: { text: string }) => m.text)).toEqual([
      "old request",
    ]);
    expect(next.body.hasMore).toBe(false);
    expect(next.body.nextCursor).toBeNull();
    const agent = await big.get("/api/messages?agent=captain&limit=1");
    expect(agent.body.total).toBe(BULK / 2 + 3);
  });

  it("returns a whole thread for any member, 404 for an unknown one", async () => {
    for (const id of ids) {
      const { status, body } = await big.get(`/api/messages?thread=${id}`);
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
    const missing = await big.get(`/api/messages?thread=${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.raw).not.toContain("thread=");
  });

  it("needs the session, a loopback Host and GET", async () => {
    expect((await big.get("/api/messages", {})).status).toBe(401);
    expect(
      (await big.get("/api/messages", { "x-crewplane-session": "no" })).status,
    ).toBe(401);
    expect(
      (
        await big.get("/api/messages", {
          ...auth,
          origin: "http://evil.example",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${big.url}/api/messages`, {
          method: "POST",
          headers: auth,
        })
      ).status,
    ).toBe(405);
  });

  it("rejects malformed, non-canonical, hostile and over-long parameters with 400, never echoed", async () => {
    const hostile = [
      "limit=0",
      "limit=01",
      "limit=001",
      "limit=010",
      "limit=+1",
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
      "id=%3Cscript%3E",
      "id=../../../etc/passwd",
      `id=${randomUUID()}&limit=5`,
      `id=${randomUUID()}&thread=${randomUUID()}`,
      "open=0",
      "open=true",
      "open=1&open=1",
      "task=%3Cimg%20src=x%3E",
      "task=../x",
      "agent=%3Cb%3E",
      "agent=a&agent=b",
      "nope=1",
      `thread=${randomUUID()}&task=P1-01`,
      `x=${"y".repeat(2000)}`,
    ];
    for (const query of hostile) {
      const { status, raw } = await big.get(`/api/messages?${query}`);
      expect(status, query).toBe(400);
      expect(raw).toBe('{"error":"Invalid messages request"}');
    }
    for (const query of ["limit=1", "limit=100", "limit=10"])
      expect((await big.get(`/api/messages?${query}`)).status, query).toBe(200);
  });
});

describe("a small board with a counting, failing reader", () => {
  let small: Awaited<ReturnType<typeof serve>>;
  let root = "";
  let dir = "";
  const fat = randomUUID();
  const SMALL = 1200;
  /** Counts the reader's file system calls and fails opens when asked. */
  const counter = {
    opens: 0,
    readdirs: 0,
    inFlight: 0,
    maxInFlight: 0,
    failEvery: 0,
  };
  const fs: Partial<MessageFs> = {
    readdir: ((...args: Parameters<typeof readdir>) => {
      counter.readdirs += 1;
      return readdir(...args);
    }) as typeof readdir,
    open: (async (...args: Parameters<typeof open>) => {
      const n = ++counter.opens;
      if (counter.failEvery && n % counter.failEvery === 0)
        throw Object.assign(new Error("EMFILE: too many open files"), {
          code: "EMFILE",
        });
      const handle = await open(...args);
      counter.inFlight += 1;
      counter.maxInFlight = Math.max(counter.maxInFlight, counter.inFlight);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        counter.inFlight -= 1;
        return close();
      };
      return handle;
    }) as typeof open,
  };
  beforeAll(async () => {
    ({ root, dir } = await project("crewplane-msgapi-small-"));
    const records: Fixture[] = [];
    for (let i = 0; i < SMALL; i++)
      records.push(
        i < 1100
          ? base(i, {
              kind: "question",
              from: "mate",
              to: "captain",
              task: i % 2 ? "P1-03" : "P1-04",
              text: `open ${i}`,
            })
          : base(i),
      );
    records.push(
      base(2000, {
        id: fat,
        text: `${"w".repeat(25000)} end`,
        task: "P1-05",
      }),
      base(2001, { text: `ctl\u0001\u0085x\ty`, task: "P1-05" }),
    );
    await writeMessageFiles(dir, records);
    small = await serve(root, { settleMs: 0, fs });
  }, hookTimeout);

  it("reads the store once, then serves pages from the cache (counted, not timed)", async () => {
    await new Promise((done) => setTimeout(done, 30));
    const before = { ...counter };
    for (let i = 0; i < 6; i++)
      expect((await small.get("/api/messages?limit=100")).status).toBe(200);
    expect(counter.readdirs - before.readdirs).toBe(1);
    expect(counter.opens - before.opens).toBe(SMALL + 2);
    expect(counter.maxInFlight).toBeLessThanOrEqual(256);
    // A new message invalidates the cached list at once (one more read).
    const id = randomUUID();
    await new Promise((done) => setTimeout(done, 30));
    await writeMessageFiles(dir, [base(99_000, { id, text: "arrived later" })]);
    const page = await small.get("/api/messages?limit=1");
    expect(page.body.messages[0].id).toBe(id);
    expect(page.body.total).toBe(SMALL + 3);
    expect(counter.readdirs - before.readdirs).toBe(2);
    expect(counter.opens - before.opens).toBe(SMALL + 2 + SMALL + 3);
    await removeTree(join(dir, `${id}.json`));
  });

  it("cuts long text at 20,000 characters with a flag, strips control characters, and reads one message whole", async () => {
    const page = await small.get("/api/messages?task=P1-05&limit=10");
    const [newest, cut] = page.body.messages;
    expect(newest.text).toBe("ctlx\ty");
    expect(newest.textTruncated).toBeUndefined();
    expect(cut.id).toBe(fat);
    expect(cut.text).toHaveLength(20000);
    expect(cut.textTruncated).toBe(true);
    const one = await small.get(`/api/messages?id=${fat}`);
    expect(one.status).toBe(200);
    expect(one.body.messages).toHaveLength(1);
    expect(one.body.messages[0].text).toBe(`${"w".repeat(25000)} end`);
    expect(one.body.messages[0].textTruncated).toBeUndefined();
    const missing = await small.get(`/api/messages?id=${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.raw).not.toContain("id=");
  });

  it("lists the open questions of one task through the open filter, with exact totals", async () => {
    const first = await small.get("/api/messages?task=P1-03&open=1&limit=100");
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(550);
    expect(first.body.messages).toHaveLength(100);
    expect(
      first.body.messages.every(
        (m: { kind: string; task: string }) =>
          m.kind === "question" && m.task === "P1-03",
      ),
    ).toBe(true);
    expect(first.body.hasMore).toBe(true);
    const all = await small.get("/api/messages?open=1&limit=100");
    expect(all.body.total).toBe(1100);
    const snapshot = await small.get("/api/snapshot");
    expect(snapshot.body.messageCounts.openByTask).toEqual({
      "P1-03": 550,
      "P1-04": 550,
    });
    // The snapshot lists the newest 1,000 of the 1,100; the counts are exact.
    expect(snapshot.body.unanswered).toHaveLength(1000);
    expect(snapshot.body.messageCounts.unanswered).toBe(1100);
  }, 60000);

  it("answers 503 with Retry-After when a file cannot be opened, never a partial board, and never caches it", async () => {
    await new Promise((done) => setTimeout(done, 30));
    const id = randomUUID();
    // Force a fresh read: a change in the directory.
    await writeMessageFiles(dir, [base(98_000, { id, text: "forces a read" })]);
    try {
      counter.failEvery = 50; // `ulimit -n` style: every 50th open fails
      const failed = await small.get("/api/messages?limit=100");
      expect(failed.status).toBe(503);
      expect(failed.headers.get("retry-after")).toBe("2");
      expect(failed.raw).not.toMatch(/EMFILE|\/|open files/);
      // Every file opened was closed before the answer: nothing is left running.
      expect(counter.inFlight).toBe(0);
      // Not cached: asking again reads again (and fails again) rather than
      // answering from a half-read board.
      const reads = counter.readdirs;
      expect((await small.get("/api/messages?limit=100")).status).toBe(503);
      expect(counter.readdirs).toBe(reads + 1);
    } finally {
      counter.failEvery = 0;
    }
    const ok = await small.get("/api/messages?limit=1");
    expect(ok.status).toBe(200);
    expect(ok.body.total).toBe(SMALL + 3);
    await removeTree(join(dir, `${id}.json`));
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
    try {
      const text = (await small.get("/api/messages?limit=100")).raw;
      expect(text).not.toContain("LEAK");
      expect(JSON.parse(text).total).toBe(SMALL + 2);
    } finally {
      await removeTree(link);
    }
  });
});

describe("records that are not messages", () => {
  it("the snapshot total, the API total and a walk to the end agree", async () => {
    const { root, dir } = await project("crewplane-msgapi-invalid-");
    await writeMessageFiles(
      dir,
      Array.from({ length: 700 }, (_, i) => base(i)),
    );
    // An empty time, a non-UUID id and an unparseable time: files named like
    // messages that the dashboard cannot page.
    for (const bad of [
      { ...base(800), at: "" },
      { ...base(801), id: "not-a-uuid" },
      { ...base(802), at: "later today" },
    ])
      writeFileSync(join(dir, `${randomUUID()}.json`), JSON.stringify(bad));
    const api = await serve(root, { settleMs: 0 });
    const snapshot = await api.get("/api/snapshot");
    expect(snapshot.body.messagesTotal).toBe(700);
    expect(snapshot.body.messagesInvalid).toBe(3);
    let cursor: string | null = snapshot.body.messagesCursor;
    let seen = snapshot.body.messages.length;
    let total = -1;
    let requests = 0;
    while (cursor) {
      const page = await api.get(`/api/messages?limit=100&before=${cursor}`);
      expect(page.status).toBe(200);
      total = page.body.total;
      seen += page.body.messages.length;
      cursor = page.body.nextCursor;
      requests += 1;
    }
    expect(requests).toBeGreaterThan(0);
    expect(total).toBe(snapshot.body.messagesTotal);
    // Window plus every older page is the whole board, nothing missing.
    expect(seen).toBe(700);
  }, 60000);
});

describe("files the board reads but the dashboard skips", () => {
  it("a link and an oversized record are left out of the snapshot and the API alike, and counted", async () => {
    const { root, dir } = await project("crewplane-msgapi-skipped-");
    await writeMessageFiles(
      dir,
      Array.from({ length: 120 }, (_, i) => base(i)),
    );
    // A message that is a link to a real message file, and one over 1 MiB.
    const target = join(root, "elsewhere.json");
    const linked = base(500);
    writeFileSync(target, JSON.stringify({ schemaVersion: 1, ...linked }));
    symlinkSync(target, join(dir, `${linked.id}.json`));
    const huge = base(501);
    writeFileSync(
      join(dir, `${huge.id}.json`),
      JSON.stringify({
        schemaVersion: 1,
        ...huge,
        padding: "p".repeat(1_100_000),
      }),
    );
    const api = await serve(root, { settleMs: 0 });
    const snapshot = await api.get("/api/snapshot");
    expect(snapshot.body.messagesTotal).toBe(120);
    expect(snapshot.body.messagesInvalid).toBe(0);
    expect(snapshot.body.messagesUnreadable).toBe(2);
    // Neither is an open question, so nothing needs the operator's attention.
    expect(snapshot.body.messagesUnreadableOpen).toBe(0);
    const page = await api.get("/api/messages?limit=100");
    expect(page.status).toBe(200);
    expect(page.body.total).toBe(120);
    // Neither is reachable, so "Show full text" can never be offered for them.
    for (const record of [linked, huge])
      expect(
        snapshot.body.messages.some((m: { id: string }) => m.id === record.id),
      ).toBe(false);
    expect((await api.get(`/api/messages?id=${huge.id}`)).status).toBe(404);
  }, 60000);
});
