import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.ts";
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
const BULK = 4500;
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
  fat2: randomUUID(),
};
let total = 0;
// The 270 oldest open questions are not listed by the snapshot (newest 1,000):
// 120 with no task and 150 of P1-03, which also has 100 newer ones that are
// listed. So P1-03 needs two pages (100 + 50) beyond what the snapshot shows.
const OPEN_GENERAL_OLD = 120;
const OPEN_OLD = 150; // open questions of P1-03, older than the 1,000 listed
const OPEN_P103_LISTED = 100; // newer open questions of P1-03, listed
const OPEN_LISTED = 897; // open questions of P1-04 (plus 3 known and the 100: 1,000 listed)
const OPEN_UNLISTED = OPEN_GENERAL_OLD + OPEN_OLD;
const OPEN_TOTAL = OPEN_UNLISTED + OPEN_P103_LISTED + OPEN_LISTED + 3;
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
  add(known.oldQuestion, 500, {
    from: "mate",
    to: "captain",
    kind: "question",
    task: "P1-01",
    text: "old open question",
  });
  add(known.oldReply, 501, {
    to: "mate",
    replyTo: known.oldQuestion,
    task: "P1-01",
    text: "old reply in an open thread",
  });
  add(known.oldNested, 502, {
    from: "mate",
    to: "captain",
    replyTo: known.oldReply,
    task: "P1-01",
    text: "old nested reply",
  });
  add(known.hostile, 504, {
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
  // The open questions older than the newest 1,000 open ones.
  for (let i = 0; i < OPEN_GENERAL_OLD; i++)
    add(randomUUID(), 20 + i, {
      from: "mate",
      to: "captain",
      kind: "question",
      task: null,
      text: `old open general #${i}`,
    });
  for (let i = 0; i < OPEN_OLD; i++)
    add(randomUUID(), 300 + i, {
      from: "mate",
      to: "captain",
      kind: "question",
      task: "P1-03",
      text: `old open P1-03 #${i}`,
    });
  // Newer open questions of the same task, which the snapshot does list.
  for (let i = 0; i < OPEN_P103_LISTED; i++)
    add(randomUUID(), 520 + i, {
      from: "mate",
      to: "captain",
      kind: "question",
      task: "P1-03",
      text: `listed open P1-03 #${i}`,
    });
  for (let i = 0; i < OPEN_LISTED; i++)
    add(randomUUID(), 700 + i, {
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
    add(
      i === 0 ? known.fat : i === 1 ? known.fat2 : randomUUID(),
      FIRST_BULK + BULK + 20 + i,
      {
        text: `FAT ${i} ${"z".repeat(25000)} THE END`,
      },
    );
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
  // Only the answer to the button is in the live region, not the counts.
  expect(await page.locator("#messages-notice").textContent()).toBe(
    "Loaded 100 older messages.",
  );
  expect(await page.locator("#messages-note").getAttribute("role")).toBeNull();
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
    .locator("#messages-notice", { hasText: "Loaded 100 older messages." })
    .waitFor();
  expect(refused).toBe(2);
  expect(requests.filter((r) => r.includes("before=")).length).toBe(2);
  expect(await page.locator("#messages-notice").textContent()).not.toContain(
    "Could not load",
  );
  // The refused attempt is the browser's own console line for a 503.
  expect(errors.filter((e) => !e.includes("503"))).toEqual([]);
  await page.close();
}, 120000);

it("caps loaded history with a clear message", async () => {
  // A search that matches few rows keeps every render small; paging, the cap
  // and its note do not depend on how many rows the search shows.
  const { page, errors } = await open("#/messages?filter=all&q=FAT");
  await page.locator("#messages .message-row").first().waitFor();
  // Click through the pages inside the browser (one round trip, not one per click).
  await page.evaluate(async () => {
    // The button names how many messages are not loaded: once it is no longer
    // "Loading..." and differs from before (or is gone), a page arrived.
    const label = () =>
      document.querySelector("#messages-load-older")?.textContent ?? "";
    const settled = (before: string) =>
      new Promise<void>((done) => {
        const end = Date.now() + 20000;
        const check = () => {
          if (
            (label() !== before && !label().startsWith("Loading")) ||
            document
              .querySelector("#messages-notice")
              ?.textContent?.includes("Could not") ||
            Date.now() > end
          )
            return done();
          setTimeout(check, 10);
        };
        check();
      });
    for (let guard = 0; guard < 80; guard++) {
      const more = document.querySelector<HTMLButtonElement>(
        "#messages .more-button",
      );
      if (!more) break;
      const text = more.textContent ?? "";
      more.click();
      if (text.startsWith("Load older")) await settled(text);
      else await new Promise((done) => requestAnimationFrame(() => done(null)));
    }
  });
  await page
    .getByText("Loaded history is capped at 2000 older messages")
    .waitFor();
  expect(await page.locator("#messages-load-older").count()).toBe(0);
  // The 2,000 older messages were really loaded: the note counts what is not.
  expect(
    await page.getByText(/older messages are not loaded/).textContent(),
  ).toMatch(/\d+ older messages are not loaded/);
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
    `${OPEN_UNLISTED} older open questions are counted but not listed`,
  );
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("a thread whose parent is outside the window is fetched; only a parent the server says is gone is called no longer retained", async () => {
  const { page, errors, requests } = await open(
    `#/messages?filter=all&thread=${known.farAnswer}`,
  );
  const thread = page.locator("#thread-detail");
  await thread.getByText("far answer").waitFor();
  await thread.getByText("far question, answered much later").waitFor();
  expect(await thread.getByText("no longer retained").count()).toBe(0);
  expect(await thread.getByText("not loaded yet").count()).toBe(0);
  expect(requests).toEqual([`/api/messages?thread=${known.farAnswer}`]);
  // An answer whose question is not on the board at all.
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/messages?filter=all&thread=${known.orphanAnswer}`);
  await thread.getByText("answer to a question that is gone").waitFor();
  await thread
    .getByText("Replies to a message that is no longer retained.")
    .waitFor();
  expect(await thread.getByText("not loaded yet").count()).toBe(0);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

const cursorOf = (value: string | null) => {
  const text = Buffer.from(value ?? "", "base64url").toString("utf8");
  return { at: text.split("|")[0], id: text.split("|")[1] };
};

it("a task with unlisted open questions loads every one of them, a page at a time, none repeated", async () => {
  const { page, errors, requests } = await open("#/tasks?task=P1-03");
  const detail = page.locator("#task-detail");
  await detail
    .getByText(`${OPEN_OLD} open questions are not listed.`)
    .waitFor();
  // The listed ones are shown; never "No open questions." for a task that has them.
  expect(await detail.getByText("No open questions.").count()).toBe(0);
  expect(await detail.getByText(/listed open P1-03 #\d+/).count()).toBe(
    OPEN_P103_LISTED,
  );
  expect(await detail.getByText(/old open P1-03 #\d+/).count()).toBe(0);
  await detail.getByRole("button", { name: "Load them" }).click();
  await detail.getByRole("button", { name: "Load more" }).waitFor();
  // The first page is the NEWEST 100 below the listed ones, not the listed ones again.
  expect(await detail.getByText(/old open P1-03 #\d+/).count()).toBe(100);
  expect(await detail.getByText(/listed open P1-03 #\d+/).count()).toBe(
    OPEN_P103_LISTED,
  );
  await detail.getByText("old open P1-03 #149").waitFor();
  expect(
    await detail.getByText("old open P1-03 #0", { exact: false }).count(),
  ).toBe(0);
  await detail.getByRole("button", { name: "Load more" }).click();
  await detail.getByText(/old open P1-03 #0$/).waitFor();
  expect(await detail.getByText(/old open P1-03 #\d+/).count()).toBe(OPEN_OLD);
  expect(await detail.getByRole("button", { name: /Load/ }).count()).toBe(0);
  expect(await detail.getByText("not listed").count()).toBe(0);
  // Every page started below the oldest question already shown.
  expect(requests).toHaveLength(2);
  const first = new URL(requests[0] as string, "http://x").searchParams;
  expect(first.get("task")).toBe("P1-03");
  expect(first.get("open")).toBe("1");
  expect(cursorOf(first.get("before")).at).toBe(atSecond(520));
  const second = new URL(requests[1] as string, "http://x").searchParams;
  expect(cursorOf(second.get("before")).at).toBe(atSecond(300 + 50));
  // A task whose open questions are all listed needs no request.
  await page.goto(`${base}#/tasks?task=P1-04`);
  await detail
    .getByText(/open P1-04 #\d+/)
    .first()
    .waitFor();
  expect(await detail.getByText("not listed").count()).toBe(0);
  expect(requests).toHaveLength(2);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("the Open tab pages in every open question beyond the newest 1,000, including ones with no task", async () => {
  const { page, errors, requests } = await open("#/messages?filter=open");
  await page.locator("#questions .message-row").first().waitFor();
  expect(await page.locator("#questions .message-row").count()).toBe(1000);
  const button = page.locator("#messages-load-open");
  expect(await button.textContent()).toContain(`${OPEN_UNLISTED} not listed`);
  expect(await page.locator("#question-count").textContent()).toBe(
    String(OPEN_TOTAL),
  );
  await button.click();
  await page.locator("#questions .message-row").nth(1099).waitFor();
  expect(await page.locator("#questions .message-row").count()).toBe(1100);
  await page.locator("#messages-load-open").click();
  await page.locator("#questions .message-row").nth(1199).waitFor();
  await page.locator("#messages-load-open").click();
  await page
    .locator("#questions .message-row")
    .nth(OPEN_TOTAL - 1)
    .waitFor();
  // Everything is reachable, nothing twice, and the button is gone.
  expect(await page.locator("#questions .message-row").count()).toBe(
    OPEN_TOTAL,
  );
  const ids = await page
    .locator("#questions .message-row")
    .evaluateAll((nodes) =>
      nodes.map((n) => (n as HTMLElement).dataset.messageId),
    );
  expect(new Set(ids).size).toBe(OPEN_TOTAL);
  expect(await page.locator("#messages-load-open").count()).toBe(0);
  expect(await page.locator("#messages-note").textContent()).not.toContain(
    "counted but not listed",
  );
  expect(
    await page.locator("#questions").getByText("old open general #0").count(),
  ).toBe(1);
  // Pages walk back from the oldest listed question, open questions only.
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    const q = new URL(request, "http://x").searchParams;
    expect(q.get("open")).toBe("1");
    expect(q.get("task")).toBeNull();
  }
  expect(
    cursorOf(
      new URL(requests[0] as string, "http://x").searchParams.get("before"),
    ).at,
  ).toBe(atSecond(500));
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
  // A full text the server cannot read says so instead of offering a retry
  // that cannot work; a failure that may pass still offers one.
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/messages?filter=all&thread=${known.fat2}`);
  await thread.getByText("FAT 1 ").waitFor();
  let calls = 0;
  await page.route("**/api/messages?id=*", (route) =>
    ++calls === 1
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: '{"error":"read"}',
        })
      : route.fulfill({
          status: 404,
          contentType: "application/json",
          body: '{"error":"not found"}',
        }),
  );
  await thread.getByRole("button", { name: "Show full text" }).click();
  await thread
    .getByRole("button", { name: "Could not load — try again" })
    .click();
  await thread.getByText("The full text is not available.").waitFor();
  expect(
    await thread.getByRole("button", { name: /try again|Show full/ }).count(),
  ).toBe(0);
  expect(errors.filter((e) => !/404|500/.test(e))).toEqual([]);
  await page.close();
}, 120000);

it("a deep link to a thread outside the bounded set fetches it; unknown and hostile ids are safe", async () => {
  const { page, errors, requests } = await open(
    `#/messages?filter=all&thread=${known.answered}`,
  );
  const thread = page.locator("#thread-detail");
  await thread.getByText("the old answer").waitFor();
  await thread.getByText("answered long ago").waitFor();
  expect(requests).toEqual([`/api/messages?thread=${known.answered}`]);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/messages?filter=all&thread=${randomUUID()}`);
  await page.getByText("Thread not found").waitFor();
  expect(errors.filter((e) => !e.includes("404"))).toEqual([]);
  const before = requests.length;
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, "#/messages?filter=all&thread=%3Cimg%20src=x%20onerror=window.__pwned=1%3E");
  await page.getByText("Thread not found").waitFor();
  expect(requests.length).toBe(before);
  expect(await page.evaluate(() => "__pwned" in window)).toBe(false);
  await page.close();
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

it("the agent filter lists an agent seen only in old messages, and search says it applies to loaded messages only", async () => {
  const { page, errors } = await open("#/messages?filter=all");
  await page.locator("#messages .message-row").first().waitFor();
  const options = await page.locator("#message-agent option").allTextContents();
  expect(options).toContain("ghost");
  await page.evaluate(() => {
    window.location.hash = "#/messages?filter=all&q=bulk";
  });
  await page
    .locator("#messages-note", {
      hasText: "apply only to the messages loaded here",
    })
    .waitFor();
  expect(
    Number(await page.locator("#message-count").textContent()),
  ).toBeLessThan(total);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("a failed fetch of the earlier part of a thread says so and offers a retry that works", async () => {
  const { page, errors } = await open("#/overview");
  let calls = 0;
  await page.route(`**/api/messages?thread=${known.farAnswer}`, (route) =>
    ++calls === 1
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: "{}",
        })
      : route.continue(),
  );
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/messages?filter=all&thread=${known.farAnswer}`);
  const thread = page.locator("#thread-detail");
  await thread
    .getByText("Could not load the earlier messages of this thread.")
    .waitFor();
  await thread.getByRole("button", { name: "Try again" }).click();
  await thread.getByText("far question, answered much later").waitFor();
  expect(calls).toBe(2);
  expect(errors.filter((e) => !/500/.test(e))).toEqual([]);
  await page.close();
}, 120000);

// The app-wide coarse-pointer rule (the zero-specificity `:where(...)` block in
// dashboard.css, #39) gives every control 44px; these buttons are measured as
// rendered, so the test also catches one that opts out of it.
it("the new buttons get the app-wide 44px touch target on a touch screen at 390px", async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    await page.goto(`${base}#token=${token}`);
    await page.locator("#loading").waitFor({ state: "hidden" });
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);
    const tall = async (selector: string) => {
      const box = await page.locator(selector).first().boundingBox();
      expect(box, selector).not.toBeNull();
      expect(
        (box?.height ?? 0) >= 43.5,
        `${selector} is ${box?.height}px tall; the app-wide coarse-pointer rule gives 44px`,
      ).toBe(true);
    };
    // "Load older open questions" (Open tab) and "Load older messages".
    await page.evaluate(() => {
      window.location.hash = "#/messages?filter=open";
    });
    await page.locator("#messages-load-open").waitFor();
    await tall("#messages-load-open");
    await page.evaluate(() => {
      window.location.hash = "#/messages?filter=all";
    });
    await page.locator("#messages .message-row").first().waitFor();
    await revealLoadOlder(page);
    await tall("#messages-load-older");
    // "Load them" / "Load more" (a task's open questions).
    await page.evaluate(() => {
      window.location.hash = "#/tasks?task=P1-03";
    });
    const load = page.locator('[data-focus-key="task-open-load"]');
    await load.waitFor();
    await tall('[data-focus-key="task-open-load"]');
    await load.click();
    await page.getByRole("button", { name: "Load more" }).waitFor();
    await tall('[data-focus-key="task-open-load"]');
    // "Show full text".
    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, `#/messages?filter=all&thread=${known.fat}`);
    await page.getByRole("button", { name: "Show full text" }).waitFor();
    await tall(`[data-focus-key="full-text:${known.fat}"]`);
  } finally {
    await context.close();
  }
}, 120000);
