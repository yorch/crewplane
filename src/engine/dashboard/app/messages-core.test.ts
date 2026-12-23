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
  answeredNow,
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
  reviewNote,
  settledRequest,
  taskCount,
  taskCountLabel,
  taskOpen,
  totalCount,
  unlistedOpen,
  unreachedOpen,
  unreadableNotes,
  unreadableOpenText,
  validThreadId,
  WINDOW_LIMITS,
  waitingCount,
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

describe("an answered question stays answered after its answer leaves the window", () => {
  // 1,100 open questions; the 100 oldest are paged in below the 1,000 listed.
  // The boards are built here from plain records (the server's rule: a question
  // is open until some answer replies to it), and the snapshot comes from the
  // real window function.
  const T0 = Date.parse("2026-01-01T00:00:00Z");
  const world = () => {
    let n = 0;
    const all: ReturnType<typeof message>[] = [];
    const add = (over: Record<string, unknown> = {}) => {
      const m = {
        ...message(n),
        id: id(n),
        at: new Date(T0 + n * 1000).toISOString(),
        ...over,
      };
      n++;
      all.push(m as ReturnType<typeof message>);
      return m as ReturnType<typeof message>;
    };
    const snapshot = () => {
      const answered = new Set<string | null>(
        all.filter((m) => m.kind === "answer").map((m) => m.replyTo),
      );
      const open = all.filter(
        (m) => m.kind === "question" && !answered.has(m.id),
      );
      return {
        ...boundMessages(all, open, []),
        updatedAt: String(all.length),
      };
    };
    return { all, add, snapshot };
  };
  const pagedIn = (
    w: ReturnType<typeof world>,
    data: ReturnType<ReturnType<typeof world>["snapshot"]>,
  ) => {
    const oldest = data.unanswered[0] as { at: string; id: string };
    const page = pageMessages(w.all, {
      before: { at: oldest.at, id: oldest.id },
      limit: 100,
      thread: null,
      id: null,
      task: null,
      agent: null,
      open: true,
    });
    const pager = createOpenPager();
    appendOpen(
      pager,
      {
        messages: page.messages,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      },
      data.unanswered,
    );
    return pager;
  };
  const ids = (list: { id: string }[]) => list.map((m) => m.id);

  it("does not list the question as open again (1,100 open, answer, then 600 more messages)", () => {
    const w = world();
    const questions = Array.from({ length: 1100 }, (_, k) =>
      w.add({ kind: "question", text: `q${k}` }),
    );
    let data = w.snapshot();
    const pager = pagedIn(w, data);
    expect(openCount(data)).toBe(1100);
    expect(pagedOpen(data, pager)).toHaveLength(100);
    const step = () => {
      const next = w.snapshot();
      retainOpen(pager, data, next);
      data = next;
    };
    // q5 is among the paged-in ones; it gets answered.
    const q5 = questions[5] as { id: string };
    expect(ids(pagedOpen(data, pager))).toContain(q5.id);
    w.add({ kind: "answer", replyTo: q5.id, text: "answered q5" });
    step();
    expect(ids(pagedOpen(data, pager))).not.toContain(q5.id);
    // 600 further messages push the answer out of the newest 500.
    for (let k = 0; k < 600; k++) {
      w.add({ kind: "update" });
      if (k % 50 === 0) step();
    }
    step();
    expect(data.messages.some((m) => m.replyTo === q5.id)).toBe(false);
    expect(ids(pagedOpen(data, pager))).not.toContain(q5.id);
    expect(ids(pager.messages)).not.toContain(q5.id);
    // Everything listed or paged is open, and nothing is missing: exact.
    expect(openCount(data)).toBe(1099);
    expect(data.unanswered.length + pagedOpen(data, pager).length).toBe(1099);
    expect(unreachedOpen(data, pager)).toBe(0);
  });

  it("starts again when the count says a closed question is still listed", () => {
    const w = world();
    const questions = Array.from({ length: 1100 }, (_, k) =>
      w.add({ kind: "question", text: `q${k}` }),
    );
    let data = w.snapshot();
    const pager = pagedIn(w, data);
    const before = pager.generation;
    w.add({ kind: "answer", replyTo: (questions[5] as { id: string }).id });
    // The memory missed the answer (as if it had been forgotten): the exact
    // count still disagrees with what is listed, so the pager starts again.
    for (let k = 0; k < 600; k++) w.add({ kind: "update" });
    const next = w.snapshot();
    pager.answered.clear();
    const previous = data;
    data = next;
    // retainOpen sees an answer-free window and the older answer nowhere.
    retainOpen(pager, { ...previous, messages: [] }, { ...next, messages: [] });
    expect(pager.started).toBe(false);
    expect(pager.messages).toEqual([]);
    expect(pager.generation).toBe(before + 1);
    expect(pagedOpen(data, pager)).toEqual([]);
  });

  it("bounds what it remembers, forgetting the oldest first", () => {
    const pager = createOpenPager();
    const replies = Array.from({ length: 20050 }, (_, k) => ({
      ...message(k),
      kind: "answer",
      replyTo: id(100000 + k),
    }));
    retainOpen(pager, { messages: replies }, { messages: [] });
    expect(pager.answered.size).toBe(20000);
    expect(pager.answered.has(id(100000))).toBe(false);
    expect(pager.answered.has(id(100000 + 20049))).toBe(true);
  });

  it("the task view shares the memory, so a fetched open question of a task is not resurrected", () => {
    const pager = createOpenPager();
    const question = { ...message(5), kind: "question", task: "P1-01" };
    // The answer was in the window once, then slid out.
    retainOpen(
      pager,
      { messages: [{ ...message(9), kind: "answer", replyTo: question.id }] },
      { messages: [message(10)] },
    );
    const current = data({ messages: [message(10)] });
    expect(answeredNow(current, pager).has(question.id)).toBe(true);
    expect(
      [question].filter((m) => !answeredNow(current, pager).has(m.id)),
    ).toEqual([]);
  });
});

describe("notes about records the dashboard leaves out", () => {
  it("says nothing when nothing was left out", () => {
    expect(unreadableNotes({})).toEqual([]);
    expect(
      unreadableNotes({
        messagesInvalid: 0,
        messagesUnreadable: 0,
        messagesUnreadableOpen: 0,
      }),
    ).toEqual([]);
  });
  it("words malformed records as malformed, not as unreadable files", () => {
    const [line, ...rest] = unreadableNotes({ messagesInvalid: 2 });
    expect(line).toBe(
      "2 records in the message store are not valid messages (no usable id or time) and are not shown or counted.",
    );
    expect(rest).toEqual([]);
    expect(unreadableNotes({ messagesInvalid: 1 })[0]).toBe(
      "1 record in the message store is not a valid message (no usable id or time) and is not shown or counted.",
    );
  });
  it("words symlinked, oversized and misnamed files as unreadable, never as invalid", () => {
    const lines = unreadableNotes({ messagesUnreadable: 3 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "3 message files in the store are not read by this dashboard (a symbolic link, not a regular file, over 1 MiB, or not named after its id) and are not shown or counted.",
    );
    expect(lines[0]).not.toContain("not valid messages");
    expect(unreadableNotes({ messagesUnreadable: 1 })[0]).toContain(
      "1 message file in the store is not read",
    );
  });
  it("says that open ones are still acted on by the supervisor", () => {
    const lines = unreadableNotes({
      messagesInvalid: 1,
      messagesUnreadable: 2,
      messagesUnreadableOpen: 2,
    });
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe(
      "2 of the records left out are open questions or requests that the supervisor still acts on; inspect the board store.",
    );
    expect(unreadableOpenText({ messagesUnreadableOpen: 1 })).toBe(
      "1 open question or request exists that this dashboard will not read (symlinked, oversized, misnamed or malformed files). The supervisor still acts on it; inspect the board store.",
    );
  });
  it("ignores counts that are not whole numbers", () => {
    expect(
      unreadableNotes({
        messagesInvalid: "9",
        messagesUnreadable: -1,
        messagesUnreadableOpen: 1.5,
      }),
    ).toEqual([]);
  });
});

it("counts and describes review requests that nobody will answer", () => {
  const review = {
    task: "T1",
    reviewer: "pi",
    pinned: "1".repeat(40),
    submitted: "2".repeat(40),
  };
  const data = {
    unanswered: [],
    messageCounts: { unanswered: 5 },
    reviewRequests: {
      a: { ...review, state: "taken-over" },
      b: { ...review, state: "replaced" },
      c: { ...review, state: "wrong-commit" },
      d: { ...review, state: "no-submission", submitted: null },
    },
  };
  expect(waitingCount(data)).toBe(3);
  expect(reviewNote(data, "a")).toContain("You took over these findings");
  expect(reviewNote(data, "b")).toContain("review 22222222");
  expect(reviewNote(data, "c")).toBe(
    "Will not start: pinned to 11111111, but T1 was submitted at 22222222.",
  );
  expect(reviewNote(data, "d")).toContain("T1 has no submission");
  expect(reviewNote(data, "constructor")).toBeNull();
  expect(settledRequest({}, "a")).toBe(false);
});
