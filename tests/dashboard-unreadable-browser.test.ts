import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Browser, chromium } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.mjs";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { failOnConsoleErrors } from "./support/console-errors.ts";
import {
  atSecond,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "./support/message-fixture.ts";

// Open questions and requests that the supervisor acts on but this dashboard
// will not read (a link, a 2 MiB file) must never be silent: an attention row
// on the Overview, the sidebar badge and an accurate note on the Messages page.
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const rec = (n: number, over: Record<string, unknown> = {}) => ({
  id: uuid(n),
  at: atSecond(n),
  from: "mate",
  to: "captain",
  kind: "question",
  task: null,
  replyTo: null,
  text: `text ${n}`,
  ...over,
});
let root = "";
let base = "";
let token = "";
let browser: Browser;
let server: ReturnType<typeof createDashboard>;

beforeAll(async () => {
  root = makeProject("crewplane-unread-browser-");
  const store = ((await coordination(["init"], root)) as { store: string })
    .store;
  const dir = join(store, "messages");
  mkdirSync(dir, { recursive: true });
  await writeMessageFiles(dir, [rec(1, { text: "the one readable question" })]);
  const target = join(root, "elsewhere.json");
  writeFileSync(
    target,
    JSON.stringify({ schemaVersion: 1, ...rec(2, { kind: "request" }) }),
  );
  symlinkSync(target, join(dir, `${uuid(2)}.json`));
  writeFileSync(
    join(dir, `${uuid(3)}.json`),
    JSON.stringify({ schemaVersion: 1, ...rec(3, { text: "Q".repeat(2e6) }) }),
  );
  // Malformed (no usable time), and not open.
  writeFileSync(
    join(dir, `${uuid(4)}.json`),
    JSON.stringify({ schemaVersion: 1, ...rec(4, { kind: "update", at: "" }) }),
  );
  token = newSessionToken();
  server = createDashboard(root, { session: { token } });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
}, 120000);
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((done) => {
    if (!server) return done();
    server.close(() => done());
  });
  await removeTree(root);
}, 120000);

async function open(hash: string) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.setDefaultTimeout(30000);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  await page.goto(`${base}#token=${token}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await page.evaluate((value) => {
    window.location.hash = value;
  }, hash);
  return { page, errors };
}

it("shows a prominent attention row on the Overview that links to the open messages", async () => {
  const { page, errors } = await open("#/overview");
  const row = page.locator("#attention .attention-row").first();
  await row.waitFor();
  const text = (await row.textContent()) ?? "";
  expect(text).toContain("Attention");
  expect(text).toContain(
    "2 open questions or requests this dashboard cannot read",
  );
  expect(text).toContain(
    "The supervisor still acts on them; inspect the board store.",
  );
  expect(await row.locator("a").getAttribute("href")).toBe(
    "#/messages?filter=open",
  );
  // The row is first, and counted by the attention badge with the readable question.
  // 2 for this row, 1 for the readable question, 1 for the fixture's missing configuration.
  expect(await page.locator("#attention-count").textContent()).toBe("4");
  // Only the readable question is listed as an open question.
  expect(await page.locator("#attention .attention-row").count()).toBe(3);
  expect(text).not.toContain("Q".repeat(20));
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("marks the sidebar Messages badge for the eye, the tooltip and a screen reader", async () => {
  const { page, errors } = await open("#/overview");
  const badge = page.locator('[data-count="messages"]');
  await badge.waitFor();
  expect((await badge.textContent())?.replace(/\s+/g, " ").trim()).toBe(
    "1 open +2! more open, not readable here",
  );
  expect(await badge.getAttribute("title")).toContain(
    "2 open questions or requests exist that this dashboard will not read",
  );
  expect(await badge.getAttribute("class")).toContain("nav-count-danger");
  expect(errors).toEqual([]);
  await page.close();
}, 120000);

it("words the Messages note for each kind of record left out", async () => {
  const { page, errors } = await open("#/messages?filter=open");
  const note = page.locator("#messages-note");
  await note.waitFor();
  const text = (await note.textContent()) ?? "";
  expect(text).toContain(
    "1 record in the message store is not a valid message (no usable id or time) and is not shown or counted.",
  );
  expect(text).toContain(
    "2 message files in the store are not read by this dashboard (a symbolic link, not a regular file, over 1 MiB, or not named after its id) and are not shown or counted.",
  );
  expect(text).toContain(
    "2 of the records left out are open questions or requests that the supervisor still acts on; inspect the board store.",
  );
  // The unreadable files are not described as malformed.
  expect(text).not.toContain("2 records in the message store are not valid");
  expect(await page.locator("#question-count").textContent()).toBe("1");
  expect(errors).toEqual([]);
  await page.close();
}, 120000);
