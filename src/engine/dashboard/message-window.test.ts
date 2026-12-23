import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Message } from "../../contracts.ts";
import { MAX_EVENT_BYTES } from "./live.ts";
import {
  boundMessages,
  compareMessages,
  countMessages,
  decodeCursor,
  encodeCursor,
  graphMessages,
  MESSAGE_AGENT_COUNT_KEYS,
  MESSAGE_ASSIGNMENT_CAP,
  MESSAGE_EXTRA_CAP,
  MESSAGE_FULL_MAX,
  MESSAGE_OPEN_CAP,
  MESSAGE_THREAD_CAP,
  MESSAGE_WINDOW_NEWEST,
  type MessagesQuery,
  pageMessages,
  parseMessagesQuery,
  projectMessage,
  readableMessageFile,
  recordBytes,
  threadMessages,
  WINDOW_TEXT_BUDGET,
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
    id: null,
    task: null,
    agent: null,
    open: false,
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
  it("keeps the requested message and its ancestors when a thread is cut", () => {
    // Pre-order: the root, 300 direct replies, the last with its own reply.
    const all: Message[] = [message(0)];
    for (let n = 1; n <= 300; n++) all.push(message(n, { replyTo: uuidOf(0) }));
    all.push(message(301, { replyTo: uuidOf(300) }));
    const page = threadMessages(all, uuidOf(301));
    const ids = page?.messages.map((m) => m.id) ?? [];
    expect(ids).toHaveLength(MESSAGE_THREAD_CAP);
    expect(ids.slice(0, 2)).toEqual([uuidOf(0), uuidOf(1)]);
    expect(ids.slice(-2)).toEqual([uuidOf(300), uuidOf(301)]);
    expect(page?.hasMore).toBe(true);
    expect(page?.total).toBe(MESSAGE_THREAD_CAP);
  });
  it("keeps the root and the nearest ancestors of a very deep reply", () => {
    const all: Message[] = [message(0)];
    for (let n = 1; n < 400; n++)
      all.push(message(n, { replyTo: uuidOf(n - 1) }));
    const ids =
      threadMessages(all, uuidOf(399))?.messages.map((m) => m.id) ?? [];
    expect(ids).toHaveLength(MESSAGE_THREAD_CAP);
    expect(ids[0]).toBe(uuidOf(0));
    expect(ids.slice(-2)).toEqual([uuidOf(398), uuidOf(399)]);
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
      id: null,
      task: null,
      agent: null,
      open: false,
    });
    const cursor = encodeCursor(message(5));
    expect(
      parse(`before=${cursor}&limit=100&task=P1-01&agent=captain`),
    ).toEqual({
      before: { at: message(5).at, id: message(5).id },
      limit: 100,
      thread: null,
      id: null,
      task: "P1-01",
      agent: "captain",
      open: false,
    });
    expect(parse("task=P1-01&open=1")).toMatchObject({
      task: "P1-01",
      open: true,
    });
    const one = randomUUID();
    expect(parse(`id=${one}`)).toMatchObject({ id: one, thread: null });
    expect(parse(`thread=${randomUUID()}&limit=5`)?.thread).toMatch(
      /^[a-f0-9-]{36}$/,
    );
  });
  it.each([
    "limit=0",
    "limit=00",
    "limit=01",
    "limit=001",
    "limit=+5",
    "limit=%2B5",
    "limit=5%20",
    "limit=١٠",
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
    "open=0",
    "open=true",
    "open=01",
    "open=1&open=1",
    `id=${randomUUID()}&limit=5`,
    `id=${randomUUID()}&task=P1-01`,
    `id=${randomUUID()}&open=1`,
    `id=${randomUUID()}&thread=${randomUUID()}`,
    `thread=${randomUUID()}&open=1`,
    "id=not-an-id",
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

describe("metadata byte limits", () => {
  const base = {
    id: "00000000-0000-4000-8000-000000000001",
    at: "2026-01-01T00:00:00Z",
    text: "t",
  };
  it("cuts each field to its UTF-8 byte limit at a character boundary and flags it", () => {
    const m = projectMessage({
      ...base,
      from: "€".repeat(64),
      to: "a".repeat(64),
      kind: "k".repeat(40),
      task: "t".repeat(100),
      replyTo: "😀".repeat(40),
      reviewCommit: "c".repeat(64),
    }) as Message;
    expect(Buffer.byteLength(m.from)).toBe(63); // 21 whole 3-byte characters
    expect(m.from).toBe("€".repeat(21));
    expect(m.to).toBe("a".repeat(64));
    expect(m.kind).toBe("k".repeat(32));
    expect(m.task).toBe("t".repeat(96));
    expect(Buffer.byteLength(m.replyTo ?? "")).toBe(64); // 16 emoji, never half of one
    expect(m.replyTo).toBe("😀".repeat(16));
    expect(m.metaTruncated).toBe(true);
  });
  it("leaves ordinary records unflagged, control characters stripped without a flag", () => {
    const m = projectMessage({
      ...base,
      from: "mate\u0001",
      to: "captain",
      kind: "update",
      task: "P1-01",
    }) as Message;
    expect(m.from).toBe("mate");
    expect(m).not.toHaveProperty("metaTruncated");
  });
});
describe("readableMessageFile", () => {
  const ok = {
    name: "00000000-0000-4000-8000-000000000001.json",
    id: "00000000-0000-4000-8000-000000000001",
    bytes: 1000,
    isRegular: true,
  };
  it("is the one rule: regular, at most 1 MiB in bytes, named after its id", () => {
    expect(readableMessageFile(ok)).toBe(true);
    expect(readableMessageFile({ ...ok, bytes: 1024 * 1024 })).toBe(true);
    expect(readableMessageFile({ ...ok, bytes: 1024 * 1024 + 1 })).toBe(false);
    expect(readableMessageFile({ ...ok, isRegular: false })).toBe(false);
    expect(
      readableMessageFile({
        ...ok,
        id: "00000000-0000-4000-8000-000000000009",
      }),
    ).toBe(false);
    expect(readableMessageFile({ ...ok, id: 5 })).toBe(false);
    // Size unknown: the other parts still apply.
    expect(readableMessageFile({ ...ok, bytes: null })).toBe(true);
  });
  it("measures a record whose estimate is large in real bytes", () => {
    // 400,000 three-byte characters: the estimate counts 400,000 units.
    expect(recordBytes({ text: "€".repeat(400000) })).toBeGreaterThan(1.1e6);
    expect(recordBytes({ text: "x".repeat(1000) })).toBeLessThan(1100);
  });
});
describe("projectMessage", () => {
  const base = {
    id: uuidOf(1),
    at: "2026-01-01T00:00:00.000Z",
    from: "x",
    to: "y",
    kind: "update",
    task: null,
    replyTo: null,
  };
  it("keeps known fields, bounds text and drops everything else", () => {
    const projected = projectMessage({
      schemaVersion: 1,
      ...base,
      text: "z".repeat(50000),
      secret: "no",
    });
    expect(projected?.text).toHaveLength(20000);
    expect(projected?.textTruncated).toBe(true);
    expect(projected).not.toHaveProperty("secret");
    expect(projected).not.toHaveProperty("schemaVersion");
    expect(projectMessage({ ...base, text: "short" })).not.toHaveProperty(
      "textTruncated",
    );
    expect(compareMessages(message(1), message(2))).toBeLessThan(0);
  });
  it("rejects what the paging cursor could not carry, so totals and walks agree", () => {
    expect(projectMessage(null)).toBeNull();
    expect(projectMessage({ id: 5, at: "x" })).toBeNull();
    expect(projectMessage({ ...base, id: "a" })).toBeNull();
    // 36 characters of the right alphabet are not an id.
    for (const id of ["-".repeat(36), "a".repeat(36)])
      expect(projectMessage({ ...base, id })).toBeNull();
    expect(projectMessage({ ...base, at: "" })).toBeNull();
    expect(projectMessage({ ...base, at: "yesterday" })).toBeNull();
    expect(
      projectMessage({ ...base, at: "2026-01-01T00:00:00Z|x" }),
    ).toBeNull();
    expect(
      projectMessage({ ...base, at: `2026-01-01T00:00:00Z${" ".repeat(40)}` }),
    ).toBeNull();
    // Every projected message round-trips through a cursor.
    const ok = projectMessage({ ...base, text: "t" }) as Message;
    expect(decodeCursor(encodeCursor(ok))).toEqual({ at: ok.at, id: ok.id });
  });
  it("strips C0 and C1 control characters but keeps tabs and newlines", () => {
    const projected = projectMessage({
      ...base,
      from: "a\u0000b",
      text: `x\u0001\u001f\u007f\u0085\u009fy\tz\nw\r!`,
    });
    expect(projected?.from).toBe("ab");
    expect(projected?.text).toBe("xy\tz\nw!");
    // A control-character body costs its real size in JSON, not six times.
    const bomb = projectMessage({ ...base, text: "\u0001".repeat(5000) });
    expect(bomb?.text).toBe("");
    // Lone surrogates become the replacement character.
    expect(projectMessage({ ...base, text: "a\ud800b" })?.text).toBe(
      "a\ufffdb",
    );
  });
  it("cuts at a character boundary and returns a fresh string", () => {
    const emoji = "\u{1F600}".repeat(12000);
    const cut = projectMessage({ ...base, text: emoji }) as Message;
    expect(cut.text.length).toBeLessThanOrEqual(20000);
    expect(cut.text.length % 2).toBe(0);
    expect(cut.textTruncated).toBe(true);
    // The longer limit used for a single-message read.
    expect(
      projectMessage({ ...base, text: "z".repeat(40000) }, MESSAGE_FULL_MAX)
        ?.text,
    ).toHaveLength(MESSAGE_FULL_MAX);
  });
});

describe("snapshot text budget", () => {
  const sizeOf = (w: { messages: Message[]; unanswered: Message[] }) =>
    Buffer.byteLength(JSON.stringify(w));
  const fat = (n: number, len: number, extra: Partial<Message> = {}) =>
    message(n, { text: "y".repeat(len), ...extra });
  it("leaves ordinary boards untouched", () => {
    const all = Array.from({ length: 600 }, (_, i) => fat(i, 400));
    const w = boundMessages(all, []);
    expect(w.messagesShortened).toBe(0);
    expect(w.messages.some((m) => m.textTruncated)).toBe(false);
  });
  it("500 messages of 20,000 characters stay far below the 8 MiB event cap, flagged", () => {
    const all = Array.from({ length: 600 }, (_, i) => fat(i, 20000));
    const w = boundMessages(all, []);
    expect(w.messages).toHaveLength(500);
    expect(sizeOf(w)).toBeLessThan(WINDOW_TEXT_BUDGET + 512 * 1024);
    expect(w.messages.every((m) => m.textTruncated === true)).toBe(true);
    expect(w.messagesShortened).toBe(500);
    expect(w.messageCounts.total).toBe(600);
  });
  it("1,000 open questions of 4,000 characters (listed twice) stay under the cap", () => {
    const all = Array.from({ length: 1500 }, (_, i) =>
      fat(i, 4000, { kind: "question" }),
    );
    const w = boundMessages(all, all);
    expect(w.unanswered).toHaveLength(1000);
    expect(sizeOf(w)).toBeLessThan(MAX_EVENT_BYTES * 0.75);
    // Actionable text is shortened last, and only as far as the budget needs.
    expect(
      Math.min(...w.unanswered.map((m) => m.text.length)),
    ).toBeGreaterThanOrEqual(1000);
    expect(w.unanswered.every((m) => m.textTruncated === true)).toBe(true);
    // The two lists carry the same text for the same message.
    const byId = new Map(w.messages.map((m) => [m.id, m.text]));
    for (const m of w.unanswered) expect(byId.get(m.id)).toBe(m.text);
  });
  it("shortens non-actionable text first and keeps an open question whole while it can", () => {
    const all = [
      ...Array.from({ length: 700 }, (_, i) => fat(i, 20000)),
      fat(700, 9000, { kind: "question" }),
    ];
    const w = boundMessages(all, [all[700] as Message]);
    const open = w.unanswered[0] as Message;
    expect(open.text).toHaveLength(9000);
    expect(open.textTruncated).toBeUndefined();
    expect(w.messages.find((m) => m.id === open.id)?.text).toHaveLength(9000);
    expect(
      w.messages.filter((m) => m.id !== open.id).every((m) => m.textTruncated),
    ).toBe(true);
  });
  it.each([
    ["ASCII", "y"],
    ["2-byte", "é"],
    ["3-byte", "世"],
  ])(
    "worst case (%s): 3,500 fat messages, 1,000 open, never over the budget plus overhead",
    (_name, ch) => {
      const all: Message[] = [];
      const open: Message[] = [];
      for (let i = 0; i < 1000; i++) {
        const q = message(all.length, {
          kind: "question",
          text: ch.repeat(20000),
        });
        all.push(q);
        open.push(q);
        for (let k = 0; k < 2; k++)
          all.push(
            message(all.length, { replyTo: q.id, text: ch.repeat(20000) }),
          );
      }
      for (let i = 0; i < 600; i++)
        all.push(message(all.length, { text: ch.repeat(20000) }));
      const w = boundMessages(all, open);
      expect(w.messages).toHaveLength(3500);
      expect(sizeOf(w)).toBeLessThan(WINDOW_TEXT_BUDGET + 2 * 1024 * 1024);
    },
  );
});

describe("aggregates", () => {
  it("counts open questions per task and messages per agent, with truncation flags", () => {
    const all = [
      message(1, { kind: "question", task: "P1-01", from: "a", to: "b" }),
      message(2, { kind: "request", task: "P1-01", from: "b", to: "a" }),
      message(3, { kind: "question", task: "P1-02", from: "a", to: "a" }),
      message(4, { kind: "answer", replyTo: uuidOf(3), from: "c", to: "a" }),
    ];
    const open = all.filter((m) => m.id !== uuidOf(3) && m.kind !== "answer");
    const counts = countMessages(all, open);
    expect(counts.openByTask).toEqual({ "P1-01": 2 });
    expect(counts.openByTaskTruncated).toBe(false);
    // `a` is counted once for the message it sent to itself.
    expect(counts.byAgent).toEqual({ a: 4, b: 2, c: 1 });
    const many = Array.from({ length: 300 }, (_, i) =>
      message(i, { from: `agent-${i}`, to: "all" }),
    );
    const wide = countMessages(many, []);
    expect(Object.keys(wide.byAgent)).toHaveLength(MESSAGE_AGENT_COUNT_KEYS);
    expect(wide.byAgentTruncated).toBe(true);
  });
  it("open filter pages exactly the board's open questions and requests", () => {
    const { all } = board(11, 600);
    const answered = new Set(
      all.filter((m) => m.kind === "answer").map((m) => m.replyTo),
    );
    const expected = all.filter(
      (m) => ["question", "request"].includes(m.kind) && !answered.has(m.id),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = pageMessages(all, {
        before: cursor ? decodeCursor(cursor) : null,
        limit: 7,
        thread: null,
        id: null,
        task: null,
        agent: null,
        open: true,
      });
      expect(page.total).toBe(expected.length);
      seen.push(...page.messages.map((m) => m.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(expected.map((m) => m.id).reverse());
  });
});

describe("paging with records that are not messages", () => {
  it("a walk reaches the end and totals agree once invalid ones are excluded", () => {
    const raw: unknown[] = [];
    for (let n = 0; n < 700; n++) raw.push(message(n));
    raw.push(
      { ...message(900), at: "" },
      { ...message(901), id: "not-a-uuid" },
    );
    const all = raw
      .flatMap((m) => projectMessage(m) ?? [])
      .sort(compareMessages);
    expect(all).toHaveLength(700);
    const w = boundMessages(all, []);
    expect(w.messagesTotal).toBe(700);
    const seen: string[] = [];
    let cursor = w.messagesCursor;
    while (cursor) {
      const page = pageMessages(all, {
        before: decodeCursor(cursor),
        limit: 100,
        thread: null,
        id: null,
        task: null,
        agent: null,
        open: false,
      });
      expect(page.total).toBe(w.messagesTotal);
      seen.push(...page.messages.map((m) => m.id));
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(700 - MESSAGE_WINDOW_NEWEST);
  });
});
