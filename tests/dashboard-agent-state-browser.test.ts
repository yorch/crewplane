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

it("says on a read-only page that an agent runs without a supervisor and how to end it", async () => {
  const runId = "1794100000001-00000000-0000-4000-8000-000000000001";
  const left = (verified: boolean) => ({
    state: "stale",
    unsupervisedRuns: [
      { runId, lane: "builder", task: "CP-101", pid: 4242, verified },
    ],
  });
  const stale = { status: "stale", pid: 4242, processAlive: true };
  const page = await open("#/agents?agent=builder", stale, left(true));
  const callout = page.locator("#agent-detail .agent-callout");
  expect(await callout.textContent()).toContain(
    "It is still running without a supervisor (PID 4242).No time limit applies to it, and the supervisor will not start until it has ended.",
  );
  expect(await callout.locator("code").textContent()).toBe(
    `crewplane cancel --lane builder --run ${runId}`,
  );
  await page.context().close();
  // A process that may be another program is not to be ended blindly.
  const doubt = await open("#/agents?agent=builder", stale, left(false));
  const text = doubt.locator("#agent-detail .agent-callout");
  expect(await text.textContent()).toContain("It may still be running");
  expect(await text.textContent()).toContain("cannot prove");
  expect(await text.locator("code").count()).toBe(0);
  await doubt.context().close();
}, 40000);

it("does not list a cancelled run as a failure", async () => {
  const cancelled = {
    status: "paused",
    pauseKind: "failure",
    cancelled: true,
    reason: "Cancelled by operator; retry when ready",
  };
  const page = await open("#/overview", cancelled);
  const row = page.locator("#attention .attention-row", {
    hasText: "The run of builder was cancelled",
  });
  expect(await row.textContent()).toContain(
    "It stays paused until you retry it.",
  );
  expect(await row.locator(".badge").getAttribute("class")).toContain(
    "tone-warning",
  );
  expect(await page.locator("#attention").textContent()).not.toContain(
    "builder stopped after a failure",
  );
  await page.context().close();
}, 40000);

it("gives a read-only page the command that lets a stopped agent run again", async () => {
  const paused = (pauseKind: string, extra: object = {}) => ({
    status: "paused",
    pauseKind,
    held: pauseKind === "operator",
    task: "CP-101",
    ...extra,
  });
  const all = { instanceHeld: true };
  const own = { held: ["builder"] };
  for (const [lane, headless, commands] of [
    [paused("failure"), {}, ["crewplane retry --lane builder"]],
    [paused("no-progress"), {}, ["crewplane retry --lane builder"]],
    [
      paused("failure", { cleanupUnverified: true }),
      {},
      [
        "crewplane retry --lane builder --task CP-101 --confirm-cleanup true --text 'Your note'",
      ],
    ],
    [paused("operator"), own, ["crewplane resume --lane builder"]],
    [
      paused("operator"),
      { ...own, ...all },
      ["crewplane resume --all true", "crewplane resume --lane builder"],
    ],
    // Still at work: the hold can be lifted all the same.
    [
      { status: "running", held: true, pauseKind: null },
      own,
      ["crewplane resume --lane builder"],
    ],
  ] as const) {
    const page = await open("#/agents?agent=builder", lane, headless);
    const callout = page.locator("#agent-detail .agent-callout");
    expect(await callout.locator("code").allTextContents()).toEqual(commands);
    expect(await callout.locator("button").count()).toBe(commands.length);
    expect(await callout.textContent()).toContain("This page is read-only.");
    expect(await callout.textContent()).not.toContain("Start it first");
    await page.context().close();
  }
  // A command sent to a supervisor that is not there would be refused later.
  const page = await open("#/agents?agent=builder", paused("failure"), {
    state: "stopped",
  });
  expect(
    await page.locator("#agent-detail .agent-callout").textContent(),
  ).toContain("Start it first with crewplane start");
  await shot(page, "recovery");
  await page.context().close();
}, 90000);
