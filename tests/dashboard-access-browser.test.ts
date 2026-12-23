import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.ts";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { createEvidenceStore } from "../src/engine/evidence/store.ts";
import { failOnConsoleErrors } from "./support/console-errors.ts";
import { makeProject, removeTree } from "./support/message-fixture.ts";
import { until } from "./support/wait.ts";
import { makePng } from "./views-fixture.ts";

// What a screen reader, a keyboard user and a printer get from the page.
const session = newSessionToken();
let browser: Browser;
let server: ReturnType<typeof createDashboard>;
let root = "";
let base = "";
let url = "";

const ask = (text: string) =>
  coordination(
    ["send", "--agent", "implementer", "--to", "coordinator"].concat([
      "--kind",
      "question",
      "--text",
      text,
    ]),
    root,
  );

beforeAll(async () => {
  root = makeProject("crewplane-access-browser-");
  const store = ((await coordination(["init"], root)) as { store: string })
    .store;
  mkdirSync(join(root, "tasks"));
  writeFileSync(
    join(root, "tasks", "T1.md"),
    "# T1: Synthetic\nOwner: implementer\n",
  );
  await ask("SECRET first question");
  const evidence = await createEvidenceStore(join(store, "evidence"));
  const run = await evidence.createRun({
    task: "T1",
    lane: "visual",
    testedCommit: "a".repeat(40),
  });
  for (const scenario of ["initial", "success"] as const)
    await evidence.append(
      run.runId,
      {
        route: "dashboard",
        scenario,
        step: 0,
        browser: "chromium",
        viewport: { width: 40, height: 25 },
        mime: "image/png",
        outcome: "captured",
        findingIds: [],
        recheckOf: null,
      },
      makePng(40, 25, [20, 120, 220]),
    );
  server = createDashboard(root, { session: { token: session } });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  url = `${base}#token=${session}`;
  browser = await chromium.launch();
}, 60000);
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((done) => server?.close(() => done()));
  await removeTree(root);
  rmSync(root, { recursive: true, force: true });
});

const errors: string[] = [];
async function open(hash = "") {
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  failOnConsoleErrors(page, errors);
  await page.goto(url);
  await page.locator("#connection", { hasText: "Live" }).waitFor();
  if (hash) await go(page, hash);
  return page;
}
const go = (page: Page, hash: string) =>
  page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
const textOf = (page: Page, id: string) =>
  page.locator(id).evaluate((node) => node.textContent);
/** Every text a live region is given from now on. */
const record = (page: Page, id: string) =>
  page.locator(id).evaluate((node) => {
    const said: string[] = [];
    Object.assign(window, { said });
    new MutationObserver(() => {
      if (node.textContent) said.push(node.textContent);
    }).observe(node, { childList: true, characterData: true, subtree: true });
  });
const said = (page: Page) =>
  page.evaluate(() => (window as unknown as { said: string[] }).said);

it("announces what a search of the messages found", async () => {
  const page = await open("#/messages?filter=all");
  try {
    const result = page.locator("#message-result");
    expect(await result.getAttribute("role")).toBe("status");
    expect(await result.textContent()).toBe("");
    await record(page, "#message-result");
    await page.locator("#message-search").fill("zzzz");
    await result.getByText("No messages found").waitFor();
    await page.locator("#message-search").fill("first question");
    await result.getByText("1 message found").waitFor();
    // A redraw with the same result says nothing again.
    await page.locator("#refresh").click();
    await page.locator("#refresh:not([aria-busy])").waitFor();
    expect(await said(page)).toEqual(["No messages found", "1 message found"]);
    await page.locator("#messages-open").click();
    await result.getByText("1 open question found").waitFor();
  } finally {
    await page.close();
  }
}, 60000);

it("announces a new question once, without its text and without alerts", async () => {
  const page = await open();
  try {
    await record(page, "#arrival-status");
    // What was already there is not news.
    expect(await textOf(page, "#arrival-status")).toBe("");
    await ask("SECRET second question");
    await page
      .locator("#arrival-status")
      .getByText("1 new open question.")
      .waitFor({ state: "attached" });
    await ask("SECRET third question");
    await until(
      async () => (await said(page)).length === 2,
      20000,
      "a second announcement",
    );
    expect(await said(page)).toEqual([
      "1 new open question.",
      "1 new open question.",
    ]);
  } finally {
    await page.close();
  }
}, 60000);

it("announces nothing for what arrived while it was disconnected", async () => {
  const page = await open();
  try {
    await record(page, "#arrival-status");
    await page.route("**/api/**", (route) => route.abort());
    await page.locator("#refresh").click();
    await page.locator("#connection", { hasText: "Disconnected" }).waitFor();
    await ask("SECRET asked during the outage");
    const count = await page.locator("#metrics").textContent();
    await page.unroute("**/api/**");
    await page.locator("#refresh").click();
    await page.locator("#connection", { hasText: "Live" }).waitFor();
    await until(
      async () => (await page.locator("#metrics").textContent()) !== count,
      20000,
      "the new question to be shown",
    );
    await page.waitForTimeout(500);
    expect(await said(page)).toEqual([]);
  } finally {
    errors.length = 0; // the aborted requests above
    await page.close();
  }
}, 60000);

it("shows where a keyboard user is, and closes dialogs on Back", async () => {
  const page = await open();
  try {
    await page.keyboard.press("g");
    await page.keyboard.press("a");
    await page.locator("#view-title", { hasText: "Agents" }).waitFor();
    const ring = () =>
      page
        .locator("#view-title")
        .evaluate((node) => [
          node === document.activeElement,
          getComputedStyle(node).outlineStyle,
        ]);
    expect(await ring()).toEqual([true, "solid"]);
    for (const [opener, dialog] of [
      ["#prefs-open", "#preferences-dialog"],
      ["#palette-open", "#palette"],
    ] as const) {
      await go(page, "#/overview");
      await go(page, "#/tasks");
      await page.locator(opener).click();
      await page.locator(`${dialog}[open]`).waitFor();
      await page.goBack();
      await page.locator("#view-title", { hasText: "Overview" }).waitFor();
      expect(await page.locator("dialog[open]").count()).toBe(0);
    }
  } finally {
    await page.close();
  }
}, 60000);

it("says which artifact the lightbox moved to", async () => {
  const page = await open("#/evidence");
  try {
    await page
      .getByRole("link", { name: /View larger/ })
      .first()
      .click();
    await page.locator("#lightbox[open]").waitFor();
    const position = page.locator("#lightbox-position");
    expect(await position.textContent()).toBe("");
    await page.keyboard.press("ArrowRight");
    await position
      .getByText(/^2 of 2, (initial|success) · dashboard$/)
      .waitFor({ state: "attached" });
    await page.keyboard.press("ArrowLeft");
    await position
      .getByText(/^1 of 2, (initial|success) · dashboard$/)
      .waitFor({ state: "attached" });
  } finally {
    await page.close();
  }
}, 60000);

it("prints without controls or scroll boxes, with exact times", async () => {
  const page = await open("#/messages?filter=all");
  try {
    await page.locator(".message-row").first().waitFor();
    await page.emulateMedia({ media: "print" });
    const style = (selector: string, property: string) =>
      page
        .locator(selector)
        .first()
        .evaluate(
          (node, name) => getComputedStyle(node).getPropertyValue(name),
          property,
        );
    expect(await style("#messages-open", "display")).toBe("none");
    expect(await style("#message-search", "display")).toBe("none");
    expect(await style("#messages time .time-relative", "display")).toBe(
      "none",
    );
    expect(await style("#messages time .time-exact", "position")).toBe(
      "static",
    );
    for (const selector of ["#run-history", "#milestones"])
      expect(await style(selector, "max-height")).toBe("none");
    await go(page, "#/audit");
    expect(await style("label:has(#audit-follow)", "display")).toBe("none");
  } finally {
    await page.close();
  }
  expect(errors).toEqual([]);
}, 60000);
