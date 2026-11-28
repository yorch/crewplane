import { describe, expect, it } from "vitest";
import {
  appendOlder,
  canLoadOlder,
  createOlder,
  mergeMessages,
  OLDER_HISTORY_CAP,
  olderPath,
  openCount,
  retainSlidOut,
  taskCount,
  totalCount,
  unlistedOpen,
  validThreadId,
  windowNote,
} from "./messages-core.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const message = (n: number) => ({
  id: id(n),
  at: new Date(Date.parse("2026-01-01T00:00:00Z") + n * 1000).toISOString(),
  from: "a",
  to: "b",
  kind: "update",
  task: null,
  replyTo: null,
  text: `m${n}`,
});
const data = (over: Record<string, unknown> = {}) => ({
  messages: [message(10), message(11)],
  unanswered: [],
  messagesTotal: 30003,
  messagesTruncated: true,
  messagesCursor: "CURSOR",
  messageCounts: { unanswered: 7, byTask: { "P1-01": 12 } },
  ...over,
});

describe("exact counts", () => {
  it("come from the aggregates, never from the bounded list", () => {
    expect(openCount(data())).toBe(7);
    expect(totalCount(data())).toBe(30003);
    expect(taskCount(data(), "P1-01", 2)).toBe(12);
    expect(taskCount(data(), "P1-09", 2)).toBe(0);
    expect(unlistedOpen(data({ unanswered: [message(1), message(2)] }))).toBe(
      5,
    );
  });
  it("fall back to the lists for an older snapshot shape", () => {
    const old = { messages: [message(1)], unanswered: [message(1)] };
    expect(openCount(old)).toBe(1);
    expect(totalCount(old)).toBe(1);
    expect(taskCount(old, "x", 4)).toBe(4);
    expect(unlistedOpen(old)).toBe(0);
  });
  it("a truncated per-task table falls back to what is loaded", () => {
    const partial = data({
      messageCounts: { byTask: {}, byTaskTruncated: true },
    });
    expect(taskCount(partial, "P9", 3)).toBe(3);
  });
});

describe("window note", () => {
  it("is honest and empty when everything is loaded", () => {
    expect(windowNote(data(), 2)).toBe(
      "Showing the newest 2 of 30003 messages (older ones are not loaded). Open questions and their threads are always included.",
    );
    expect(
      windowNote(data({ messagesTruncated: false, messagesTotal: 2 }), 2),
    ).toBe("");
  });
});

describe("paging state", () => {
  it("starts at the snapshot cursor, chains cursors, dedupes and stops at the end", () => {
    const older = createOlder();
    const snapshot = data();
    expect(canLoadOlder(snapshot, older)).toBe(true);
    expect(olderPath(snapshot, older)).toBe(
      "/api/messages?limit=100&before=CURSOR",
    );
    const added = appendOlder(
      older,
      {
        messages: [message(9), message(10), message(8)],
        nextCursor: "NEXT",
        hasMore: true,
      },
      snapshot.messages,
    );
    // message 10 is already loaded.
    expect(added).toBe(2);
    expect(olderPath(snapshot, older)).toBe(
      "/api/messages?limit=100&before=NEXT",
    );
    appendOlder(older, { messages: [], nextCursor: null, hasMore: false }, []);
    expect(canLoadOlder(snapshot, older)).toBe(false);
    expect(olderPath(snapshot, older)).toBeNull();
  });
  it("never grows beyond the cap, and ignores malformed rows", () => {
    const older = createOlder();
    const page = {
      messages: Array.from({ length: OLDER_HISTORY_CAP + 50 }, (_, n) =>
        message(n + 100),
      ).concat([{ id: 5 } as never, null as never]),
      nextCursor: "N",
      hasMore: true,
    };
    expect(appendOlder(older, page, [])).toBe(OLDER_HISTORY_CAP);
    expect(older.messages).toHaveLength(OLDER_HISTORY_CAP);
    expect(canLoadOlder(data(), older)).toBe(false);
  });
  it("keeps what slides out of the window so no gap opens below it", () => {
    const older = createOlder();
    appendOlder(
      older,
      { messages: [message(5)], nextCursor: "N", hasMore: true },
      [],
    );
    const previous = data({ messages: [message(10), message(11)] });
    const next = data({ messages: [message(11), message(12)] });
    retainSlidOut(older, previous, next);
    expect(
      (older.messages as Array<{ text: string }>).map((m) => m.text),
    ).toEqual(["m5", "m10"]);
    // Nothing is kept before anything was paged in.
    const fresh = createOlder();
    retainSlidOut(fresh, previous, next);
    expect(fresh.messages).toEqual([]);
  });
  it("merges by id, first list wins, in board order", () => {
    const a = { ...message(2), text: "first" };
    const b = { ...message(2), text: "second" };
    expect(
      mergeMessages([message(3), a], [b, message(1)]).map((m) => m.text),
    ).toEqual(["m1", "first", "m3"]);
  });
});

it("recognises only canonical thread ids", () => {
  expect(validThreadId(id(1))).toBe(true);
  for (const bad of ["", "x", "<script>", `${id(1)}x`, undefined, 5])
    expect(validThreadId(bad)).toBe(false);
});
