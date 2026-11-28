import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.mjs";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { failOnConsoleErrors } from "./support/console-errors.ts";

// The Messages view on a board far larger than the snapshot window: a real
// browser against the real server, with 30,000 messages written straight into
// the store. The snapshot carries the newest messages and everything still
// open; older history is paged in and a thread outside the window is fetched.
const BULK = 30000;
const t0 = Date.parse("2026-01-01T00:00:00Z");
const HOSTILE = '<img src=x onerror="window.__pwned=1"> hostile question';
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
};
let total = 0;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-msgs-browser-")));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n");
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  const store = ((await coordination(["init"], root)) as { store: string })
    .store;
  const dir = join(store, "messages");
  const write = (
    id: string,
    at: number,
    over: Record<string, unknown> = {},
  ) => {
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({
        schemaVersion: 1,
        id,
        at: new Date(t0 + at * 1000).toISOString(),
        from: "captain",
        to: "all",
        kind: "update",
        task: null,
        replyTo: null,
        text: `bulk ${at}`,
        ...over,
      }),
    );
    total += 1;
  };
  for (let i = 0; i < BULK; i++) write(randomUUID(), 100 + i);
  write(known.oldQuestion, 1, {
    from: "mate",
    to: "captain",
    kind: "question",
    task: "P1-01",
    text: "old open question",
  });
  write(known.oldReply, 2, {
    from: "captain",
    to: "mate",
    kind: "update",
    replyTo: known.oldQuestion,
    task: "P1-01",
    text: "old reply in an open thread",
  });
  write(known.oldNested, 3, {
    from: "mate",
    to: "captain",
    kind: "update",
    replyTo: known.oldReply,
    task: "P1-01",
    text: "old nested reply",
  });
  write(known.hostile, 4, {
    from: "mate",
    to: "captain",
    kind: "request",
    text: HOSTILE,
  });
  write(known.answered, 5, {
    from: "mate",
    to: "captain",
    kind: "question",
    task: "P1-02",
    text: "answered long ago",
  });
  write(known.answer, 6, {
    from: "captain",
    to: "mate",
    kind: "answer",
    replyTo: known.answered,
    task: "P1-02",
    text: "the old answer",
  });
  write(known.newest, 100 + BULK + 10, {
    from: "mate",
    to: "captain",
    kind: "question",
    text: "newest open question",
  });
  token = newSessionToken();
  server = createDashboard(root, {
    session: { token },
    live: { intervalMs: 500 },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
}, 180000);
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => {
    if (!server) return done();
    server.close(() => done());
  });
  rmSync(root, { recursive: true, force: true });
}, 60000);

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

it("stays live and shows exact counts on a 30,000 message board", async () => {
  const { page, errors } = await open("#/overview");
  // The snapshot is far below the stream's size cap: live updates, not polling.
  await page.locator('#connection-wrap[data-mode="live"]').waitFor();
  expect(await page.locator("#connection-wrap").getAttribute("data-mode")).toBe(
    "live",
  );
  const metric = page.locator("#metrics .metric", {
    hasText: "Open questions / requests",
  });
  expect(await metric.locator("strong").textContent()).toBe("3");
  expect(await page.locator('[data-count="messages"]').textContent()).toContain(
    "3",
  );
  const body = await page.evaluate(async () => {
    const response = await (
      window as unknown as { crewplaneFetch: typeof fetch }
    ).crewplaneFetch("/api/snapshot");
    const text = await response.text();
    return { bytes: text.length, data: JSON.parse(text) };
  });
  expect(body.bytes).toBeLessThan(1024 * 1024);
  expect(body.data.messagesTotal).toBe(total);
  expect(body.data.messageCounts.total).toBe(total);
  expect(body.data.messageCounts.unanswered).toBe(3);
  expect(body.data.messages.length).toBeLessThan(1000);
  await page.goto(`${base}#/messages?filter=all`);
  await page.locator("#messages .message-row").first().waitFor();
  expect(await page.locator("#message-count").textContent()).toBe(
    String(total),
  );
  expect(await page.locator("#question-count").textContent()).toBe("3");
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
  // Open the newest message's thread; selection must survive loading.
  await page.locator("#messages .message-row").first().click();
  const selected = await page.evaluate(() => window.location.hash);
  expect(selected).toContain("thread=");
  // Reveal the loaded rows first (the page shows 100 at a time), then the
  // button that asks the server for older ones appears.
  for (let guard = 0; guard < 20; guard++) {
    if ((await page.locator("#messages-load-older").count()) > 0) break;
    await page.locator("#messages .more-button").first().click();
  }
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
  // The count in the tab stays the exact board total.
  expect(await page.locator("#message-count").textContent()).toBe(
    String(total),
  );
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("caps loaded history with a clear message", async () => {
  const { page, errors } = await open("#/messages?filter=all");
  await page.locator("#messages .message-row").first().waitFor();
  for (let guard = 0; guard < 60; guard++) {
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
  expect(await rows(page)).toBeLessThan(3500);
  expect(await noOverflow(page)).toBe(true);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("open questions outside the window are listed with their whole thread", async () => {
  const { page, errors } = await open(
    `#/messages?filter=open&thread=${known.oldNested}`,
  );
  await page.locator("#questions .message-row").first().waitFor();
  expect(await page.locator("#questions .message-row").count()).toBe(3);
  const thread = page.locator("#thread-detail");
  await thread.getByText("old open question").waitFor();
  await thread.getByText("old reply in an open thread").waitFor();
  await thread.getByText("old nested reply").waitFor();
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
  // The filtered counts are loaded counts, never the board total.
  expect(
    Number(await page.locator("#message-count").textContent()),
  ).toBeLessThan(total);
  expect(errors).toEqual([]);
  await page.close();
}, 120000);
