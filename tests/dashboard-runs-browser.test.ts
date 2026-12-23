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
