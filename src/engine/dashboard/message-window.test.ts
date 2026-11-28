import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Message } from "../../contracts.ts";
import {
  boundMessages,
  compareMessages,
  decodeCursor,
  encodeCursor,
  graphMessages,
  MESSAGE_ASSIGNMENT_CAP,
  MESSAGE_EXTRA_CAP,
  MESSAGE_OPEN_CAP,
  MESSAGE_THREAD_CAP,
  MESSAGE_WINDOW_NEWEST,
  type MessagesQuery,
  pageMessages,
  parseMessagesQuery,
  projectMessage,
  threadMessages,
} from "./message-window.ts";

// Small deterministic generator (mulberry32) so a failing seed reproduces.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const t0 = Date.parse("2026-01-01T00:00:00Z");
const uuidOf = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const message = (n: number, extra: Partial<Message> = {}): Message => ({
  id: uuidOf(n),
  at: new Date(t0 + n * 1000).toISOString(),
  from: "captain",
  to: "all",
  kind: "update",
  task: null,
  replyTo: null,
  text: `m${n}`,
  ...extra,
});

/** A random board: updates, questions/requests, answers and replies. */
function board(seed: number, size: number) {
  const next = rng(seed);
  const all: Message[] = [];
  for (let n = 0; n < size; n++) {
    const roll = next();
    const earlier = all.length ? all[Math.floor(next() * all.length)] : null;
    const kind =
      roll < 0.1
        ? "question"
        : roll < 0.15
          ? "request"
          : roll < 0.3 && earlier
            ? "answer"
            : "update";
    all.push(
      message(n, {
        kind,
        task: next() < 0.5 ? `P1-0${Math.floor(next() * 4)}` : null,
        replyTo:
          kind === "answer" || (kind === "update" && next() < 0.2)
            ? (earlier?.id ?? null)
            : null,
      }),
    );
  }
  const answered = new Set(
    all.filter((m) => m.kind === "answer").map((m) => m.replyTo),
  );
  const unanswered = all.filter(
    (m) => ["question", "request"].includes(m.kind) && !answered.has(m.id),
  );
  return { all, unanswered };
}
const threadIds = (all: Message[], id: string) => {
  const byId = new Map(all.map((m) => [m.id, m]));
  let root = byId.get(id) as Message;
  while (root.replyTo && byId.has(root.replyTo))
    root = byId.get(root.replyTo) as Message;
  const out = new Set<string>([root.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of all)
      if (m.replyTo && out.has(m.replyTo) && !out.has(m.id)) {
        out.add(m.id);
        grew = true;
      }
  }
  return out;
};

describe("boundMessages", () => {
  it("keeps a small board whole and exact", () => {
    const { all, unanswered } = board(1, 120);
    const window = boundMessages(all, unanswered);
    expect(window.messages).toEqual(all);
    expect(window.messagesTruncated).toBe(false);
    expect(window.messagesIncluded).toBe(120);
  });

  it("property: bounded, ordered, exact aggregates, nothing actionable hidden", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const size = 700 + seed * 217;
      const { all, unanswered } = board(seed, size);
      const window = boundMessages(all, unanswered);
      const ids = window.messages.map((m) => m.id);
      const included = new Set(ids);
      // Bound respected.
      expect(window.messages.length).toBeLessThanOrEqual(
        MESSAGE_WINDOW_NEWEST + MESSAGE_OPEN_CAP + MESSAGE_EXTRA_CAP,
      );
      // Ordering is the board's order and nothing repeats.
      expect(included.size).toBe(ids.length);
      const position = new Map(all.map((m, i) => [m.id, i]));
      const positions = ids.map((id) => position.get(id) as number);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      // The newest are always there.
      for (const m of all.slice(-MESSAGE_WINDOW_NEWEST))
        expect(included.has(m.id)).toBe(true);
      // Every open message is included, and so is its whole thread.
      expect(window.unanswered.map((m) => m.id)).toEqual(
        unanswered.map((m) => m.id),
      );
      for (const open of unanswered) {
        expect(included.has(open.id)).toBe(true);
        for (const id of threadIds(all, open.id))
          expect(included.has(id), `seed ${seed}: thread of ${open.id}`).toBe(
            true,
          );
      }
      // Aggregates are over the whole board, not the bounded list.
      expect(window.messagesTotal).toBe(size);
      expect(window.messagesIncluded).toBe(window.messages.length);
      expect(window.messagesTruncated).toBe(window.messages.length < size);
      expect(window.messageCounts.total).toBe(size);
      expect(window.messageCounts.unanswered).toBe(unanswered.length);
      expect(window.messageCounts.openQuestions).toBe(
        unanswered.filter((m) => m.kind === "question").length,
      );
      expect(window.messageCounts.openRequests).toBe(
        unanswered.filter((m) => m.kind === "request").length,
      );
      const byKind: Record<string, number> = {};
      for (const m of all) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
      expect(window.messageCounts.byKind).toEqual(byKind);
      const byTask: Record<string, number> = {};
      for (const m of all)
        if (m.task) byTask[m.task] = (byTask[m.task] ?? 0) + 1;
      expect(window.messageCounts.byTask).toEqual(byTask);
    }
  });

  it("is deterministic", () => {
    const { all, unanswered } = board(7, 1500);
    expect(boundMessages(all, unanswered)).toEqual(
      boundMessages(all, unanswered),
    );
  });

  it("an old open question brings its full thread, capped per thread", () => {
    const all: Message[] = [message(0, { kind: "question" })];
    for (let n = 1; n <= 300; n++)
      all.push(message(n, { kind: "update", replyTo: uuidOf(n - 1) }));
    for (let n = 301; n < 1600; n++) all.push(message(n));
    const unanswered = [all[0] as Message];
    const window = boundMessages(all, unanswered);
    const ids = new Set(window.messages.map((m) => m.id));
    expect(ids.has(uuidOf(0))).toBe(true);
    // The thread contributes at most MESSAGE_THREAD_CAP messages in total.
    const fromThread = all.slice(0, 301).filter((m) => ids.has(m.id)).length;
    expect(fromThread).toBe(MESSAGE_THREAD_CAP);
    expect(window.messages.length).toBeLessThanOrEqual(
      MESSAGE_WINDOW_NEWEST + MESSAGE_THREAD_CAP + 1,
    );
  });

  it("caps open messages and thread extras, and still reports the exact counts", () => {
    const all: Message[] = [];
    for (let n = 0; n < 3500; n++) all.push(message(n, { kind: "question" }));
    const window = boundMessages(all, all);
    expect(window.unanswered).toHaveLength(MESSAGE_OPEN_CAP);
    expect(window.unanswered[0]?.id).toBe(uuidOf(3500 - MESSAGE_OPEN_CAP));
    expect(window.messageCounts.unanswered).toBe(3500);
    expect(window.messageCounts.unansweredIncluded).toBe(MESSAGE_OPEN_CAP);
    expect(window.messageCounts.openQuestions).toBe(3500);
    expect(window.messagesTotal).toBe(3500);
    expect(window.messagesTruncated).toBe(true);
  });

  it("carries messages of current assignments, a bounded number each", () => {
    const all: Message[] = [];
    for (let n = 0; n < 2000; n++)
      all.push(
        message(
          n,
          n < 100
            ? { assignmentId: "assign-1" }
            : n < 120
              ? { assignmentId: "done" }
              : {},
        ),
      );
    const window = boundMessages(all, [], ["assign-1"]);
    const ids = new Set(window.messages.map((m) => m.id));
    const mine = all.filter((m) => m.assignmentId === "assign-1");
    // The newest MESSAGE_ASSIGNMENT_CAP of them; the accepted one is not carried.
    expect(mine.filter((m) => ids.has(m.id))).toHaveLength(
      MESSAGE_ASSIGNMENT_CAP,
    );
    expect(ids.has(mine[99]?.id as string)).toBe(true);
    expect(all.some((m) => m.assignmentId === "done" && ids.has(m.id))).toBe(
      false,
    );
  });
});

describe("graphMessages", () => {
  it("always sees open questions, and never exceeds the limit", () => {
    const all: Message[] = [message(0, { kind: "question" })];
    for (let n = 1; n < 4000; n++) all.push(message(n));
    const picked = graphMessages(
      all,
      [all[0] as Message],
      ["question", "update"],
    );
    expect(picked.messages).toHaveLength(1000);
    expect(picked.messages[0]?.id).toBe(uuidOf(0));
    expect(picked.unansweredIds).toEqual([uuidOf(0)]);
    expect(picked).toEqual(
      graphMessages(all, [all[0] as Message], ["question", "update"]),
    );
  });
});

describe("paging", () => {
  const queryOf = (over: Partial<MessagesQuery> = {}): MessagesQuery => ({
    before: null,
    limit: 50,
    thread: null,
    task: null,
    agent: null,
    ...over,
  });
  it("walks the whole board newest first without gaps or repeats", () => {
    const { all } = board(3, 777);
    const seen: string[] = [];
    let before: MessagesQuery["before"] = null;
    for (let guard = 0; guard < 100; guard++) {
      const page = pageMessages(all, queryOf({ before, limit: 100 }));
      expect(page.total).toBe(777);
      seen.push(...page.messages.map((m) => m.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      before = decodeCursor(page.nextCursor as string);
      expect(before).not.toBeNull();
    }
    expect(seen).toEqual(all.toReversed().map((m) => m.id));
  });
  it("a cursor survives the cursor message disappearing and new ones arriving", () => {
    const { all } = board(4, 300);
    const first = pageMessages(all, queryOf({ limit: 10 }));
    const cursor = decodeCursor(first.nextCursor as string);
    const without = all.filter((m) => m.id !== all[289]?.id);
    const grown = [...without, message(5000), message(5001)];
    const second = pageMessages(grown, queryOf({ before: cursor, limit: 5 }));
    expect(second.messages.map((m) => m.id)).toEqual(
      without
        .slice(-15, -10)
        .toReversed()
        .map((m) => m.id),
    );
  });
  it("filters by task and agent with an exact filtered total", () => {
    const { all } = board(5, 400);
    const page = pageMessages(all, queryOf({ task: "P1-01", limit: 20 }));
    const expected = all.filter((m) => m.task === "P1-01");
    expect(page.total).toBe(expected.length);
    expect(page.messages.map((m) => m.id)).toEqual(
      expected
        .slice(-20)
        .toReversed()
        .map((m) => m.id),
    );
    const byAgent = pageMessages(all, queryOf({ agent: "nobody" }));
    expect(byAgent).toEqual({
      messages: [],
      nextCursor: null,
      hasMore: false,
      total: 0,
    });
  });
  it("returns the full thread for any member, and null for an unknown one", () => {
    const all = [
      message(1, { kind: "question" }),
      message(2, { replyTo: uuidOf(1), kind: "answer" }),
      message(3, { replyTo: uuidOf(2) }),
      message(4),
    ];
    for (const id of [1, 2, 3]) {
      const page = threadMessages(all, uuidOf(id));
      expect(page?.messages.map((m) => m.id)).toEqual([
        uuidOf(1),
        uuidOf(2),
        uuidOf(3),
      ]);
      expect(page?.hasMore).toBe(false);
    }
    expect(threadMessages(all, uuidOf(99))).toBeNull();
    // A reply whose parent is gone is still found by its parent's id.
    const orphan = [message(7, { replyTo: uuidOf(6) })];
    expect(threadMessages(orphan, uuidOf(6))?.messages).toHaveLength(1);
  });
  it("bounds a long thread and says so", () => {
    const all: Message[] = [message(0)];
    for (let n = 1; n < 400; n++)
      all.push(message(n, { replyTo: uuidOf(n - 1) }));
    const page = threadMessages(all, uuidOf(399));
    expect(page?.messages).toHaveLength(MESSAGE_THREAD_CAP);
    expect(page?.hasMore).toBe(true);
  });
});

describe("query and cursor parsing", () => {
  const valid = {
    task: (v: string) => /^P\d+-\d+$/.test(v),
    agent: (v: string) => /^[a-z][a-z0-9-]*$/.test(v),
  };
  const parse = (search: string) =>
    parseMessagesQuery(new URLSearchParams(search), valid);
  it("accepts the documented parameters", () => {
    expect(parse("")).toEqual({
      before: null,
      limit: 50,
      thread: null,
      task: null,
      agent: null,
    });
    const cursor = encodeCursor(message(5));
    expect(
      parse(`before=${cursor}&limit=100&task=P1-01&agent=captain`),
    ).toEqual({
      before: { at: message(5).at, id: message(5).id },
      limit: 100,
      thread: null,
      task: "P1-01",
      agent: "captain",
    });
    expect(parse(`thread=${randomUUID()}&limit=5`)?.thread).toMatch(
      /^[a-f0-9-]{36}$/,
    );
  });
  it.each([
    "limit=0",
    "limit=101",
    "limit=-1",
    "limit=1.5",
    "limit=abc",
    "limit=1&limit=2",
    "limit=",
    "unknown=1",
    "before=%00",
    "before=not-a-cursor",
    `before=${"A".repeat(200)}`,
    `before=${Buffer.from("nope|x").toString("base64url")}`,
    `before=${Buffer.from(`2026-01-01T00:00:00Z|${"z".repeat(36)}`).toString("base64url")}`,
    "thread=../../etc",
    "thread=x",
    `thread=${randomUUID()}&task=P1-01`,
    `thread=${randomUUID()}&before=${encodeCursor(message(1))}`,
    "task=../x",
    "task=P1-01&task=P1-02",
    "agent=Not%20Valid",
    `agent=${"a".repeat(700)}`,
  ])("rejects %s", (search) => {
    expect(parse(search)).toBeNull();
  });
  it("cursors are canonical and round-trip", () => {
    const m = message(9);
    expect(decodeCursor(encodeCursor(m))).toEqual({ at: m.at, id: m.id });
    // A non-canonical encoding of a valid cursor is refused.
    expect(decodeCursor(`${encodeCursor(m)}A`)).toBeNull();
    expect(decodeCursor("")).toBeNull();
  });
});

describe("projectMessage", () => {
  it("keeps known fields, bounds text and drops everything else", () => {
    const projected = projectMessage({
      schemaVersion: 1,
      id: "a",
      at: "2026-01-01T00:00:00.000Z",
      from: "x",
      to: "y",
      kind: "update",
      task: null,
      replyTo: null,
      text: "z".repeat(50000),
      secret: "no",
    });
    expect(projected?.text).toHaveLength(20000);
    expect(projected).not.toHaveProperty("secret");
    expect(projected).not.toHaveProperty("schemaVersion");
    expect(projectMessage(null)).toBeNull();
    expect(projectMessage({ id: 5, at: "x" })).toBeNull();
    // Legacy display metadata (an empty time) is kept, not silently dropped.
    expect(projectMessage({ id: "a", at: "" })?.at).toBe("");
    expect(compareMessages(message(1), message(2))).toBeLessThan(0);
  });
});
