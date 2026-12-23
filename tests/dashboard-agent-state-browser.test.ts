import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { gotoRoute, settleView } from "./support/route.ts";
import { buildViewsFixture, type ViewsFixture } from "./views-fixture.ts";

// What the page says about an agent that is not simply running or idle, on a
// read-only dashboard: the snapshot is edited, everything else is real.
type Json = Record<string, unknown>;
let browser: Browser;
let fixture: ViewsFixture;

beforeAll(async () => {
  fixture = await buildViewsFixture({ noEvidence: true });
  browser = await chromium.launch();
}, 90000);
afterAll(async () => {
  await browser?.close();
  await fixture?.stop();
});

/** Opens a page whose agent `builder` and supervisor are as given. */
async function open(hash: string, lane: Json, headless: Json = {}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.route("**/api/events", (route) => route.abort());
  await page.route("**/api/snapshot", async (route) => {
    const response = await route.fetch();
    const real = await response.json();
    Object.assign(real.headless, { state: "running" }, headless);
    Object.assign(
      real.headless.lanes.find((l: Json) => l.lane === "builder"),
      lane,
    );
    await route.fulfill({ response, json: real });
  });
  await page.goto(`${fixture.base}#token=${fixture.session}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await gotoRoute(page, hash);
  await settleView(page);
  return page;
}
const shot = async (page: Page, name: string) => {
  if (process.env.SHOT_DIR)
    await page.screenshot({ path: join(process.env.SHOT_DIR, `${name}.png`) });
};

it("shows an agent that waits for a slot as queued, with the reason in words", async () => {
  const waiting = {
    status: "idle",
    scheduling: {
      code: "COORDINATOR_RESERVED",
      position: 1,
      nextEligibleAt: null,
    },
  };
  const page = await open("#/overview", waiting);
  const glance = page.locator('.agent-glance [data-lane="builder"]');
  expect(await glance.locator(".badge").textContent()).toBe("Queued");
  await gotoRoute(page, "#/agents?agent=builder");
  await settleView(page);
  expect(
    await page
      .locator('#headless-lanes [data-lane="builder"] [data-label="Process"]')
      .textContent(),
  ).toBe("Queued");
  expect(
    await page.locator("#agent-detail .agent-callout").textContent(),
  ).toContain(
    "Queued: One run slot is kept for the coordinator and the others are in use. It starts when another agent's run ends.",
  );
  await shot(page, "queued");
  await page.context().close();
}, 40000);
