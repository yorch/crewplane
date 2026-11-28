import { describe, expect, it } from "vitest";
import {
  boundMessages,
  decodeCursor,
  encodeCursor,
  MESSAGE_ASSIGNMENT_CAP,
  MESSAGE_EXTRA_CAP,
  MESSAGE_OPEN_CAP,
  MESSAGE_THREAD_CAP,
  MESSAGE_WINDOW_NEWEST,
  pageMessages,
} from "../message-window.ts";
import {
  appendOlder,
  appendOpen,
  canLoadOlder,
  canLoadOpen,
  encodeCursor as clientCursor,
  createOlder,
  createOpenPager,
  cursorParts,
  fetchRetry,
  GAP_NOTICE,
  mergeMessages,
  OLDER_HISTORY_CAP,
  olderPath,
  oldestOf,
  openCount,
  openPagerPath,
  pagedOpen,
  retainOpen,
  retainSlidOut,
  retryDelayMs,
  taskCount,
  taskCountLabel,
  taskOpen,
  totalCount,
  unlistedOpen,
  unreachedOpen,
  validThreadId,
  WINDOW_LIMITS,
  windowGap,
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
    expect(taskCount(data(), "P1-01", 2)).toEqual({ count: 12, exact: true });
    expect(taskCount(data(), "P1-09", 2)).toEqual({ count: 0, exact: true });
    expect(taskCountLabel(data(), "P1-01", 2)).toBe("12");
    expect(unlistedOpen(data({ unanswered: [message(1), message(2)] }))).toBe(
      5,
    );
  });
  it("fall back to the lists for an older snapshot shape", () => {
    const old = { messages: [message(1)], unanswered: [message(1)] };
    expect(openCount(old)).toBe(1);
    expect(totalCount(old)).toBe(1);
    expect(taskCount(old, "x", 4)).toEqual({ count: 4, exact: false });
    expect(unlistedOpen(old)).toBe(0);
  });
  it("a truncated per-task table falls back to what is loaded", () => {
    const partial = data({
      messageCounts: { byTask: {}, byTaskTruncated: true },
    });
    expect(taskCount(partial, "P9", 3)).toEqual({ count: 3, exact: false });
    // Never shown as exact: the label says it is a lower bound.
    expect(taskCountLabel(partial, "P9", 3)).toBe("at least 3");
  });
  it("per-task open counts are exact, or unknown when their table was cut", () => {
    const listed = [{ ...message(1), task: "P1-01" }];
    const exact = data({
      unanswered: listed,
      messageCounts: {
        unanswered: 5,
        openByTask: { "P1-01": 3 },
        openByTaskTruncated: false,
      },
    });
    expect(taskOpen(exact, "P1-01")).toMatchObject({ count: 3, missing: 2 });
    // A task absent from a complete table has no open questions.
    expect(taskOpen(exact, "P9")).toMatchObject({ count: 0, missing: 0 });
    const cut = data({
      unanswered: [],
      messageCounts: {
        unanswered: 5,
        openByTask: {},
        openByTaskTruncated: true,
      },
    });
    expect(taskOpen(cut, "P9")).toMatchObject({ count: null, unknown: true });
  });
});

describe("window note", () => {
  it("is honest and empty when everything is loaded", () => {
    expect(windowNote(data(), 2)).toBe(
      `Showing the newest 2 of 30003 messages (older ones are not loaded). ${WINDOW_LIMITS}`,
    );
    // It states the caps instead of claiming open questions are always there.
    expect(WINDOW_LIMITS).not.toMatch(/always/);
    expect(WINDOW_LIMITS).toContain("1,000");
    expect(WINDOW_LIMITS).toContain("200");
    expect(windowNote(data({ messagesShortened: 3 }), 2)).toContain(
      "3 messages have shortened text",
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
  it("a burst larger than the window clears the loaded history instead of leaving a hole", () => {
    const uuid = (n: number) => id(n);
    const mk = (n: number) => ({
      id: uuid(n),
      at: new Date(Date.parse("2026-01-01T00:00:00Z") + n * 1000).toISOString(),
      from: "a",
      to: "all",
      kind: "update",
      task: null,
      replyTo: null,
      text: `m${n}`,
    });
    const board = Array.from({ length: 2000 }, (_, n) => mk(n));
    const snap = () => {
      const w = boundMessages(board, []);
      return {
        messages: w.messages,
        unanswered: [],
        messagesTotal: board.length,
        messagesTruncated: w.messagesTruncated,
        messagesCursor: w.messagesCursor,
        messageCounts: { unanswered: 0 },
      };
    };
    let current = snap();
    const older = createOlder();
    appendOlder(
      older,
      pageMessages(board, {
        before: decodeCursor(current.messagesCursor as string),
        limit: 100,
        thread: null,
        id: null,
        task: null,
        agent: null,
        open: false,
      }),
      current.messages,
    );
    // Fewer than a window of new messages: no gap, history is kept.
    for (let n = 2000; n < 2100; n++) board.push(mk(n));
    let next = snap();
    expect(windowGap(current, next)).toBe(false);
    retainSlidOut(older, current, next);
    current = next;
    expect(older.messages.length).toBeGreaterThan(100);
    const generation = older.generation;
    // 700 more arrive between two snapshots (a hidden tab).
    for (let n = 2100; n < 2800; n++) board.push(mk(n));
    next = snap();
    expect(windowGap(current, next)).toBe(true);
    retainSlidOut(older, current, next);
    expect(older.messages).toEqual([]);
    expect(older.started).toBe(false);
    expect(older.generation).toBe(generation + 1);
    expect(older.notice).toBe(GAP_NOTICE);
    // Paging starts again at the new window, so loaded rows are gap-free.
    expect(canLoadOlder(next, older)).toBe(true);
    expect(olderPath(next, older)).toContain(
      encodeURIComponent(next.messagesCursor as string),
    );
    const loaded = mergeMessages(next.messages);
    const numbers = loaded.map((m) => Number.parseInt(m.id.slice(-12), 16));
    for (let k = 1; k < numbers.length; k++)
      expect(numbers[k]).toBe((numbers[k - 1] as number) + 1);
  });
  it("reads a paging cursor", () => {
    const m = message(3);
    expect(cursorParts(encodeCursor(m))).toEqual({ at: m.at, id: m.id });
    expect(cursorParts("%%%")).toBeNull();
    expect(cursorParts(undefined)).toBeNull();
    expect(MESSAGE_WINDOW_NEWEST + MESSAGE_OPEN_CAP + MESSAGE_EXTRA_CAP).toBe(
      3500,
    );
    expect(MESSAGE_THREAD_CAP + MESSAGE_ASSIGNMENT_CAP).toBeGreaterThan(0);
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

describe("fetchRetry", () => {
  const answer = (status: number, retryAfter?: string) =>
    new Response("{}", {
      status,
      headers: retryAfter ? { "Retry-After": retryAfter } : {},
    });
  it("honours Retry-After on a 503, then gives up after the bounded retries", async () => {
    const waits: number[] = [];
    let calls = 0;
    const response = await fetchRetry(
      async () => {
        calls += 1;
        return answer(503, "2");
      },
      { sleep: async (ms: number) => void waits.push(ms) },
    );
    expect(response.status).toBe(503);
    expect(calls).toBe(3);
    expect(waits).toEqual([2000, 4000]);
  });
  it("returns the first non-503 answer and never retries other errors", async () => {
    let calls = 0;
    const recovered = await fetchRetry(
      async () => answer(++calls === 1 ? 503 : 200, "1"),
      { sleep: async () => undefined },
    );
    expect(recovered.status).toBe(200);
    expect(calls).toBe(2);
    calls = 0;
    const failed = await fetchRetry(async () => {
      calls += 1;
      return answer(500);
    });
    expect(failed.status).toBe(500);
    expect(calls).toBe(1);
  });
  it("clamps the wait and stops when aborted", async () => {
    expect(retryDelayMs(answer(503, "9999"), 0)).toBe(10000);
    expect(retryDelayMs(answer(503, "abc"), 0)).toBe(2000);
    expect(retryDelayMs(answer(503), 1)).toBe(4000);
    const controller = new AbortController();
    const waiting = fetchRetry(async () => answer(503, "10"), {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      fetchRetry(async () => answer(200), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("window gap detection", () => {
  const window = (
    from: number,
    to: number,
    over: Record<string, unknown> = {},
  ) => {
    const messages = Array.from({ length: to - from }, (_, k) =>
      message(from + k),
    );
    return {
      messages,
      unanswered: [],
      messagesTotal: to,
      messagesTruncated: true,
      messagesCursor: encodeCursor(messages[0] as ReturnType<typeof message>),
      messageCounts: { unanswered: 0 },
      ...over,
    };
  };
  it("one future-stamped message does not disable gap detection", () => {
    const poisoned = {
      ...message(9000),
      at: "2099-01-01T00:00:00.000Z",
    };
    const previous = window(1000, 1500);
    previous.messages.push(poisoned);
    // 700 new messages arrived: the next window starts after everything real.
    const next = window(2200, 2700);
    expect(windowGap(previous, next)).toBe(true);
  });
  it("500 or more new messages (the exact count) is a gap even when times say otherwise", () => {
    const previous = window(1000, 1500, { messagesTotal: 1500 });
    previous.messages.push({
      ...message(9000),
      at: "2099-01-01T00:00:00.000Z",
    });
    // Times that look continuous (the next window starts inside the previous).
    const next = window(1100, 1600, { messagesTotal: 2000 });
    expect(windowGap(previous, next)).toBe(true);
    expect(windowGap(previous, { ...next, messagesTotal: 1999 })).toBe(false);
  });
});

describe("older history cap", () => {
  it("counts only messages paged in, never ones that slid out of the window", () => {
    const older = createOlder();
    const loaded: ReturnType<typeof message>[] = [];
    appendOlder(
      older,
      { messages: [message(1)], hasMore: true, nextCursor: "c" },
      loaded,
    );
    expect(older.paged).toBe(1);
    // 3,000 messages slid out of the window while the page stayed open.
    const previous = {
      messages: Array.from({ length: 3000 }, (_, k) => message(100 + k)),
    };
    const next = { messages: [] as unknown[], messagesCursor: undefined };
    retainSlidOut(older, previous, next);
    expect(older.messages.length).toBeGreaterThan(OLDER_HISTORY_CAP);
    expect(older.paged).toBe(1);
    expect(
      canLoadOlder({ messagesTruncated: true, messagesCursor: "c" }, older),
    ).toBe(true);
  });
});

describe("open question pager", () => {
  const open = (n: number, task: string | null = null) => ({
    ...message(n),
    kind: "question",
    task,
  });
  it("builds the cursor the server reads, and starts below the oldest listed question", () => {
    expect(clientCursor(message(3))).toBe(encodeCursor(message(3)));
    const data = {
      unanswered: [open(50), open(51)],
      messageCounts: { unanswered: 5 },
    };
    expect(oldestOf(data.unanswered)?.id).toBe(id(50));
    const pager = createOpenPager();
    expect(canLoadOpen(data, pager)).toBe(true);
    expect(openPagerPath(data, pager)).toBe(
      `/api/messages?open=1&limit=100&before=${encodeURIComponent(encodeCursor(open(50)))}`,
    );
    expect(unreachedOpen(data, pager)).toBe(3);
  });
  it("pages older open questions, never twice, and stops when the server says no more", () => {
    const data = {
      unanswered: [open(50)],
      messages: [],
      messageCounts: { unanswered: 4 },
    };
    const pager = createOpenPager();
    expect(
      appendOpen(
        pager,
        {
          messages: [open(49), open(48), open(50)],
          hasMore: true,
          nextCursor: "next",
        },
        data.unanswered,
      ),
    ).toBe(2);
    expect(pagedOpen(data, pager).map((m: { id: string }) => m.id)).toEqual([
      id(48),
      id(49),
    ]);
    expect(openPagerPath(data, pager)).toContain("before=next");
    expect(unreachedOpen(data, pager)).toBe(1);
    appendOpen(
      pager,
      { messages: [open(47)], hasMore: false, nextCursor: null },
      [...data.unanswered, ...pager.messages],
    );
    expect(pager.done).toBe(true);
    expect(canLoadOpen(data, pager)).toBe(false);
    expect(unreachedOpen(data, pager)).toBe(0);
  });
  it("a paged question that was answered meanwhile is no longer shown", () => {
    const data = {
      unanswered: [open(50)],
      messages: [{ ...message(60), kind: "answer", replyTo: id(49) }],
      messageCounts: { unanswered: 2 },
    };
    const pager = createOpenPager();
    appendOpen(
      pager,
      { messages: [open(49), open(48)], hasMore: false },
      data.unanswered,
    );
    expect(pagedOpen(data, pager).map((m: { id: string }) => m.id)).toEqual([
      id(48),
    ]);
  });
  it("keeps a question that slid out of the listed ones, so the pager has no hole", () => {
    const pager = createOpenPager();
    const previous = {
      unanswered: [open(50), open(51)],
      messages: [],
      messagesTotal: 10,
    };
    appendOpen(
      pager,
      { messages: [open(40)], hasMore: true, nextCursor: "n" },
      previous.unanswered,
    );
    // q50 left the newest-1,000 list (a newer question arrived); q51 was answered.
    const next = {
      unanswered: [open(52)],
      messages: [{ ...message(70), kind: "answer", replyTo: id(51) }],
      messagesTotal: 12,
    };
    retainOpen(pager, previous, next);
    expect((pager.messages as { id: string }[]).map((m) => m.id)).toEqual([
      id(40),
      id(50),
    ]);
  });
});
