import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { failOnConsoleErrors } from "./support/console-errors.ts";
import { gotoRoute, settleView } from "./support/route.ts";
import { buildViewsFixture, type ViewsFixture } from "./views-fixture.ts";

// The run list: what became of each run, and moving through it by keyboard.
let browser: Browser;
let fixture: ViewsFixture;
let traces = "";

/** The recorded runs, newest first. */
const files = () =>
  readdirSync(traces)
    .filter((name) => name.endsWith(".meta.json"))
    .sort()
    .reverse();
const edit = (name: string | undefined, change: object) => {
  const path = join(traces, String(name));
  const meta = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...meta, ...change }), { mode: 0o600 });
};

beforeAll(async () => {
  fixture = await buildViewsFixture({ noEvidence: true });
  traces = join(fixture.root, ".crewplane-state", "operational-traces");
  const names = files();
  const paused = { status: "paused" };
  edit(names[0], { ...paused, finalState: "waiting", outcome: "finished" });
  edit(names[1], { ...paused, outcome: "failed" });
  edit(names[2], { ...paused, outcome: "cancelled" });
  edit(names[3], { ...paused, outcome: "timed-out" });
  edit(names[4], {
    status: "finished",
    finalState: "needs_operator",
    outcome: "decision",
  });
  edit(names[5], paused);
  browser = await chromium.launch();
}, 90000);
afterAll(async () => {
  await browser?.close();
  await fixture?.stop();
});

async function open(width = 1440) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
  });
  const page: Page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  await page.goto(`${fixture.base}#token=${fixture.session}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await gotoRoute(page, "#/runs");
  await settleView(page);
  await page.locator("#run-history .run-row").nth(7).waitFor();
  return { page, errors };
}

it("says how each run ended, apart from the agent's pause", async () => {
  const { page, errors } = await open();
  expect(
    await page.locator("#run-history .run-row .badge").allInnerTexts(),
  ).toEqual([
    "Finished",
    "Failed",
    "Cancelled",
    "Timed out",
    "Asked for a decision",
    "Ended, outcome not recorded",
    "Running",
    "Running",
  ]);
  const summary = page.locator("#run-summary");
  await summary.getByText("Finished", { exact: true }).waitFor();
  expect(await summary.textContent()).toContain(
    "reported waiting · the agent paused after it",
  );
  if (process.env.SHOT_DIR)
    await page.screenshot({ path: join(process.env.SHOT_DIR, "runs.png") });
  expect(errors).toEqual([]);
  await page.context().close();
}, 60000);

it("is one Tab stop, moved by the arrow keys, and Enter goes on to the timeline", async () => {
  const { page, errors } = await open();
  const rows = page.locator("#run-history .run-row");
  const stops = () =>
    rows.evaluateAll((all) =>
      all.flatMap((row, i) => ((row as HTMLElement).tabIndex === 0 ? [i] : [])),
    );
  const at = () =>
    rows.evaluateAll((all) =>
      all.indexOf(document.activeElement as HTMLElement),
    );
  // The run that is shown is where Tab enters the list.
  expect(await stops()).toEqual([0]);
  await page.locator("#run-task").focus();
  await page.keyboard.press("Tab");
  expect(await at()).toBe(0);
  const seen: number[] = [];
  for (const key of ["ArrowUp", "ArrowDown", "ArrowDown", "End", "ArrowDown"]) {
    await page.keyboard.press(key);
    seen.push(await at());
  }
  expect(seen).toEqual([0, 1, 2, 7, 7]);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  // The list is read again every 2.5 seconds; the place in it stays.
  await page.waitForTimeout(3000);
  expect([await at(), await stops()]).toEqual([1, [1]]);
  // Moving alone opens nothing.
  expect(await rows.nth(0).getAttribute("aria-pressed")).toBe("true");
  await page.keyboard.press("Tab");
  expect(await at()).toBe(-1);
  await page.keyboard.press("Shift+Tab");
  expect(await at()).toBe(1);
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.activeElement?.id === "timeline-heading",
  );
  expect(await rows.nth(1).getAttribute("aria-pressed")).toBe("true");
  // Enter on the run that is already open goes there, too.
  await rows.nth(1).focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.activeElement?.id === "timeline-heading",
  );
  // A click with the mouse on a wide screen leaves the focus on the row.
  await rows.nth(2).click();
  await page.waitForTimeout(300);
  expect(await at()).toBe(2);
  expect(errors).toEqual([]);
  await page.context().close();
}, 60000);
