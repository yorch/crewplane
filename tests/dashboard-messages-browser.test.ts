import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.mjs";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { failOnConsoleErrors } from "./support/console-errors.ts";
import {
  atSecond,
  type Fixture,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "./support/message-fixture.ts";

// The Messages view on a board far larger than the snapshot window: a real
// browser against the real server, with synthetic messages written straight
// into the store (one shared fixture for every test in this file). The
// snapshot carries the newest messages and everything still open (up to its
// caps); older history is paged in, a thread outside the window is fetched,
// and the open questions the snapshot cannot list are fetched on request.
const BULK = 12000;
const HOSTILE = '<img src=x onerror="window.__pwned=1"> hostile question';
const FAT = 120;
let root = "";
let base = "";
let token = "";
let browser: Browser;
let server: ReturnType<typeof createDashboard>;
const known = {
  oldQuestion: randomUUID(),
  oldReply: randomUUID(),
  oldNested: randomUUID(),
  hostile: randomUUID(),
  answered: randomUUID(),
  answer: randomUUID(),
  newest: randomUUID(),
  farQuestion: randomUUID(),
  farAnswer: randomUUID(),
  orphanAnswer: randomUUID(),
  fat: randomUUID(),
};
let total = 0;
const OPEN_OLD = 100; // open questions of P1-03, older than the 1,000 listed
const OPEN_LISTED = 997; // open questions of P1-04 (plus 3 known: 1,000 listed)
const OPEN_TOTAL = OPEN_OLD + OPEN_LISTED + 3;
const FIRST_BULK = 2000;

beforeAll(async () => {
  root = makeProject("crewplane-msgs-browser-");
  const store = ((await coordination(["init"], root)) as { store: string })
    .store;
  const dir = join(store, "messages");
  mkdirSync(join(root, "tasks"), { recursive: true });
  for (const id of ["P1-03", "P1-04"])
    writeFileSync(
      join(root, "tasks", `${id}.md`),
      `# ${id} — Synthetic\nOwner lane: B. Status: queued\n`,
    );
  const records: Fixture[] = [];
  const add = (
    id: string,
    at: number,
    over: Record<string, unknown> = {},
  ): Fixture => {
    const record: Fixture = {
      id,
      at: atSecond(at),
      from: "captain",
      to: "all",
      kind: "update",
      task: null,
      replyTo: null,
      text: `bulk ${at}`,
      ...over,
    };
    records.push(record);
    return record;
  };
  for (let i = 0; i < BULK; i++) add(randomUUID(), FIRST_BULK + i);
  add(known.oldQuestion, 200, {
    from: "mate",
    to: "captain",
    kind: "question",
    task: "P1-01",
    text: "old open question",
  });
  add(known.oldReply, 201, {
    to: "mate",
    replyTo: known.oldQuestion,
    task: "P1-01",
    text: "old reply in an open thread",
  });
  add(known.oldNested, 202, {
    from: "mate",
    to: "captain",
    replyTo: known.oldReply,
    task: "P1-01",
    text: "old nested reply",
  });
  add(known.hostile, 204, {
    from: "mate",
    to: "captain",
    kind: "request",
    text: HOSTILE,
  });
  add(known.answered, 5, {
    from: "mate",
    to: "captain",
    kind: "question",
    task: "P1-02",
    text: "answered long ago",
  });
  add(known.answer, 6, {
    to: "mate",
    kind: "answer",
    replyTo: known.answered,
    task: "P1-02",
    text: "the old answer",
  });
  // An agent seen only in the oldest messages.
  add(randomUUID(), 7, { from: "ghost", to: "captain", text: "from the past" });
  // 100 open questions older than the newest 1,000 open ones.
  for (let i = 0; i < OPEN_OLD; i++)
    add(randomUUID(), 20 + i, {
      from: "mate",
      to: "captain",
      kind: "question",
      task: "P1-03",
      text: `old open P1-03 #${i}`,
    });
  for (let i = 0; i < OPEN_LISTED; i++)
    add(randomUUID(), 300 + i, {
      from: "mate",
      to: "captain",
      kind: "question",
      task: "P1-04",
      text: `open P1-04 #${i}`,
    });
  // A question answered about 700 messages later: only the answer is in the window.
  add(known.farQuestion, FIRST_BULK + BULK - 700, {
    from: "mate",
    to: "captain",
    kind: "question",
    task: "P1-06",
    text: "far question, answered much later",
  });
  add(known.farAnswer, FIRST_BULK + BULK + 10, {
    to: "mate",
    kind: "answer",
    replyTo: known.farQuestion,
    task: "P1-06",
    text: "far answer",
  });
  // An answer whose question is not on the board at all.
  add(known.orphanAnswer, FIRST_BULK + BULK + 11, {
    to: "mate",
    kind: "answer",
    replyTo: randomUUID(),
    task: "P1-07",
    text: "answer to a question that is gone",
  });
  // Enough long text in the window to exceed its text budget.
  for (let i = 0; i < FAT; i++)
    add(i === 0 ? known.fat : randomUUID(), FIRST_BULK + BULK + 20 + i, {
      text: `FAT ${i} ${"z".repeat(25000)} THE END`,
    });
  add(known.newest, FIRST_BULK + BULK + 500, {
    from: "mate",
    to: "captain",
    kind: "question",
    text: "newest open question",
  });
  total = records.length;
  await writeMessageFiles(dir, records);
  token = newSessionToken();
  server = createDashboard(root, {
    session: { token },
    live: { intervalMs: 500 },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
}, 240000);
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((done) => {
    if (!server) return done();
    server.close(() => done());
  });
  await removeTree(root);
}, 120000);

async function open(hash: string, width = 1440) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(30000);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  const requests: string[] = [];
  page.on("request", (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname === "/api/messages") requests.push(`${pathname}${search}`);
  });
  await page.goto(`${base}#token=${token}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await page.evaluate((value) => {
    window.location.hash = value;
  }, hash);
  return { page, errors, requests };
}
const rows = (page: Page) => page.locator("#messages .message-row").count();
const noOverflow = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
/** Reveals the loaded rows (100 at a time) until the "load older" button shows. */
async function revealLoadOlder(page: Page) {
  for (let guard = 0; guard < 60; guard++) {
    if ((await page.locator("#messages-load-older").count()) > 0) return;
    await page.locator("#messages .more-button").first().click();
  }
}

it("stays live and shows exact counts beside a bounded list", async () => {
  const { page, errors } = await open("#/overview");
  // The snapshot is far below the stream's size cap: live updates, not polling.
  await page.locator('#connection-wrap[data-mode="live"]').waitFor();
  const metric = page.locator("#metrics .metric", {
    hasText: "Open questions / requests",
  });
  expect(await metric.locator("strong").textContent()).toBe(String(OPEN_TOTAL));
  const body = await page.evaluate(async () => {
    const response = await (
      window as unknown as { crewplaneFetch: typeof fetch }
    ).crewplaneFetch("/api/snapshot");
    const text = await response.text();
    return { bytes: text.length, data: JSON.parse(text) };
  });
  expect(body.bytes).toBeLessThan(4 * 1024 * 1024);
  expect(body.data.messagesTotal).toBe(total);
  expect(body.data.messageCounts.total).toBe(total);
  expect(body.data.messageCounts.unanswered).toBe(OPEN_TOTAL);
  expect(body.data.unanswered).toHaveLength(1000);
  expect(body.data.messagesShortened).toBeGreaterThan(0);
  // The attention badge is the sum of what its rows stand for, and the
  // "more" summary counts the same way: rows shown plus "more" is the badge.
  const badge = Number(await page.locator("#attention-count").textContent());
  const hidden = Number(
    (await page.locator("#attention summary").textContent())?.match(
      /^(\d+) more/,
    )?.[1],
  );
  const shown = await page.locator("#attention > .attention-list > li").count();
  expect(shown).toBe(8);
  expect(hidden).toBeGreaterThan(OPEN_TOTAL - 1000 - 8);
  expect(badge).toBe(shown + hidden);
  await page.goto(`${base}#/messages?filter=all`);
  await page.locator("#messages .message-row").first().waitFor();
  expect(await page.locator("#message-count").textContent()).toBe(
    String(total),
  );
  expect(await page.locator("#question-count").textContent()).toBe(
    String(OPEN_TOTAL),
  );
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("says honestly how much is loaded, loads older messages and keeps selection and scroll", async () => {
  const { page, errors, requests } = await open("#/messages?filter=all");
  const note = page.locator("#messages-note");
  await note.waitFor();
  const text = (await note.textContent()) ?? "";
  expect(text).toMatch(
    new RegExp(`Showing the newest \\d+ of ${total} messages`),
  );
  expect(text).toContain("older ones are not loaded");
  // The note states the caps rather than claiming open questions always show.
  expect(text).toContain("up to the newest 1,000");
  expect(text).not.toContain("always included");
  await page.locator("#messages .message-row").first().click();
  const selected = await page.evaluate(() => window.location.hash);
  expect(selected).toContain("thread=");
  await revealLoadOlder(page);
  await page.locator("#messages-load-older").scrollIntoViewIfNeeded();
  const scroll = await page.evaluate(() => window.scrollY);
  const beforeLoad = await rows(page);
  await page.locator("#messages-load-older").click();
  await page.waitForFunction(
    (n) => document.querySelectorAll("#messages .message-row").length > n,
    beforeLoad,
  );
  expect(await rows(page)).toBeGreaterThanOrEqual(beforeLoad + 100);
  expect(requests.some((r) => r.includes("before="))).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
  expect(await page.evaluate(() => window.location.hash)).toBe(selected);
  expect(await page.locator(".message-row.is-selected").count()).toBe(1);
  expect(await page.locator("#messages-note").textContent()).toContain(
    "Loaded 100 older messages.",
  );
  expect(await page.locator("#message-count").textContent()).toBe(
    String(total),
  );
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("a busy server (503 with Retry-After) is retried instead of failing at once", async () => {
  const { page, errors, requests } = await open("#/messages?filter=all");
  await page.locator("#messages .message-row").first().waitFor();
  let refused = 0;
  await page.route("**/api/messages?*before=*", async (route) => {
    if (refused++ === 0)
      return route.fulfill({
        status: 503,
        headers: { "Retry-After": "1", "Content-Type": "application/json" },
        body: '{"error":"busy"}',
      });
    return route.continue();
  });
  await revealLoadOlder(page);
  await page.locator("#messages-load-older").click();
  await page
    .locator("#messages-note", { hasText: "Loaded 100 older messages." })
    .waitFor();
  expect(refused).toBe(2);
  expect(requests.filter((r) => r.includes("before=")).length).toBe(2);
  expect(await page.locator("#messages-note").textContent()).not.toContain(
    "Could not load",
  );
  // The refused attempt is the browser's own console line for a 503.
  expect(errors.filter((e) => !e.includes("503"))).toEqual([]);
  await page.close();
}, 120000);

it("caps loaded history with a clear message", async () => {
  const { page, errors } = await open("#/messages?filter=all");
  await page.locator("#messages .message-row").first().waitFor();
  for (let guard = 0; guard < 80; guard++) {
    const more = page.locator("#messages .more-button");
    if ((await more.count()) === 0) break;
    const label = (await more.first().textContent()) ?? "";
    const before = await rows(page);
    await more.first().click();
    if (label.startsWith("Load older"))
      await page.waitForFunction(
        (n) =>
          document.querySelectorAll("#messages .message-row").length > n ||
          document
            .querySelector("#messages-note")
            ?.textContent?.includes("Could not"),
        before,
      );
  }
  await page
    .getByText("Loaded history is capped at 2000 older messages")
    .waitFor();
  expect(await page.locator("#messages-load-older").count()).toBe(0);
  // The snapshot's window (about 1,500 here) plus the 2,000 older messages.
  expect(await rows(page)).toBeLessThan(3600);
  expect(await noOverflow(page)).toBe(true);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("open questions outside the window are listed with their whole thread", async () => {
  const { page, errors } = await open(
    `#/messages?filter=open&thread=${known.oldNested}`,
  );
  await page.locator("#questions .message-row").first().waitFor();
  expect(await page.locator("#questions .message-row").count()).toBe(1000);
  const thread = page.locator("#thread-detail");
  await thread.getByText("old open question").waitFor();
  await thread.getByText("old reply in an open thread").waitFor();
  await thread.getByText("old nested reply").waitFor();
  expect(await page.locator("#messages-note").textContent()).toContain(
    "100 older open questions are counted but not listed",
  );
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("an answer in the window whose question is hundreds of messages older shows the question after loading it", async () => {
  const { page, errors, requests } = await open(
    `#/messages?filter=all&thread=${known.farAnswer}`,
  );
  const thread = page.locator("#thread-detail");
  await thread.getByText("far answer").waitFor();
  await thread.getByText("far question, answered much later").waitFor();
  expect(await thread.getByText("no longer retained").count()).toBe(0);
  expect(await thread.getByText("not loaded yet").count()).toBe(0);
  expect(requests).toEqual([`/api/messages?thread=${known.farAnswer}`]);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("only a parent the server says is gone is called no longer retained", async () => {
  const { page, errors } = await open(
    `#/messages?filter=all&thread=${known.orphanAnswer}`,
  );
  const thread = page.locator("#thread-detail");
  await thread.getByText("answer to a question that is gone").waitFor();
  await thread
    .getByText("Replies to a message that is no longer retained.")
    .waitFor();
  expect(await thread.getByText("not loaded yet").count()).toBe(0);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("a task whose open questions are all older than the listed ones says so and loads them", async () => {
  const { page, errors, requests } = await open("#/tasks?task=P1-03");
  const detail = page.locator("#task-detail");
  await detail
    .getByText(`${OPEN_OLD} open questions are not listed.`)
    .waitFor();
  // Never "No open questions." for a task that has them.
  expect(await detail.getByText("No open questions.").count()).toBe(0);
  await detail.getByRole("button", { name: "Load them" }).click();
  await detail.getByText("old open P1-03 #0").waitFor();
  expect(await detail.getByText(/old open P1-03 #\d+/).count()).toBe(OPEN_OLD);
  expect(requests).toEqual(["/api/messages?task=P1-03&open=1&limit=100"]);
  expect(await detail.getByText("not listed").count()).toBe(0);
  // A task whose open questions are all listed needs no request.
  await page.goto(`${base}#/tasks?task=P1-04`);
  await detail
    .getByText(/open P1-04 #\d+/)
    .first()
    .waitFor();
  expect(await detail.getByText("not listed").count()).toBe(0);
  expect(requests).toHaveLength(1);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("the agent filter lists an agent seen only in old messages", async () => {
  const { page, errors } = await open("#/messages?filter=all");
  await page.locator("#messages .message-row").first().waitFor();
  const options = await page.locator("#message-agent option").allTextContents();
  expect(options).toContain("ghost");
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("shortened text is marked and the full text is one click away", async () => {
  const { page, errors, requests } = await open(
    `#/messages?filter=all&thread=${known.fat}`,
  );
  const thread = page.locator("#thread-detail");
  await thread.getByText("FAT 0 ").waitFor();
  await thread.getByText("Text shortened").waitFor();
  const shortened = await thread.locator(".prose").first().textContent();
  expect((shortened ?? "").length).toBeLessThan(5000);
  expect(await thread.getByText("THE END").count()).toBe(0);
  await thread.getByRole("button", { name: "Show full text" }).click();
  await thread.getByText("THE END").waitFor();
  expect(await thread.getByText("Text shortened").count()).toBe(0);
  expect(requests).toEqual([`/api/messages?id=${known.fat}`]);
  expect(await page.locator("#messages-note").textContent()).toMatch(
    /messages have shortened text/,
  );
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("a deep link to a thread outside the bounded set fetches it; unknown and hostile ids are safe", async () => {
  const fetched = await open(`#/messages?filter=all&thread=${known.answered}`);
  await fetched.page
    .locator("#thread-detail")
    .getByText("the old answer")
    .waitFor();
  await fetched.page
    .locator("#thread-detail")
    .getByText("answered long ago")
    .waitFor();
  expect(fetched.requests).toEqual([`/api/messages?thread=${known.answered}`]);
  expect(fetched.errors).toEqual([]);
  await fetched.page.close();

  const unknown = await open(`#/messages?filter=all&thread=${randomUUID()}`);
  await unknown.page.getByText("Thread not found").waitFor();
  expect(unknown.errors.filter((e) => !e.includes("404"))).toEqual([]);
  await unknown.page.close();

  const hostile = await open(
    "#/messages?filter=all&thread=%3Cimg%20src=x%20onerror=window.__pwned=1%3E",
  );
  await hostile.page.getByText("Thread not found").waitFor();
  expect(hostile.requests).toEqual([]);
  expect(hostile.errors).toEqual([]);
  await hostile.page.close();
}, 120000);

it("hostile message text is inert and nothing overflows at 1440 and 390", async () => {
  for (const width of [1440, 390]) {
    const { page, errors } = await open(
      `#/messages?filter=open&thread=${known.hostile}`,
      width,
    );
    await page
      .locator("#thread-detail")
      .getByText("hostile question")
      .waitFor();
    expect(await page.evaluate(() => "__pwned" in window)).toBe(false);
    expect(await page.locator("#thread-detail img").count()).toBe(0);
    expect(await page.locator("#questions img").count()).toBe(0);
    expect(await noOverflow(page)).toBe(true);
    await page.goto(`${base}#/messages?filter=all`);
    await page.locator("#messages .message-row").first().waitFor();
    expect(await noOverflow(page)).toBe(true);
    expect(errors).toEqual([]);
    await page.close();
  }
}, 120000);

it("search and filters say they apply to loaded messages only", async () => {
  const { page, errors } = await open("#/messages?filter=all&q=bulk");
  await page.locator("#messages .message-row").first().waitFor();
  expect(await page.locator("#messages-note").textContent()).toContain(
    "apply only to the messages loaded here",
  );
  expect(
    Number(await page.locator("#message-count").textContent()),
  ).toBeLessThan(total);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);
