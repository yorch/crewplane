import { mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.mjs";
import { createDashboard } from "../src/engine/dashboard.ts";
import { failOnConsoleErrors } from "./support/console-errors.ts";
import { gotoRoute, settleView, trackLoads } from "./support/route.ts";
import {
  ALLOWED_EXEMPTIONS,
  auditPage,
  checkTruncation,
  formatAudit,
  hasProblems,
  TOUCH_MINIMUM,
  trackClickListeners,
  unexpectedExemptions,
} from "./support/touch-audit.ts";
import { buildViewsFixture, type ViewsFixture } from "./views-fixture.ts";

// The whole-app touch rule (docs/dashboard-design.md, "Touch targets"): with a
// coarse pointer every interactive control on every view and dialog is at
// least 44 x 44 CSS pixels. The only exemption is the graph svg, which the
// page itself declares with data-touch-exempt="equivalent". One shared audit
// (tests/support/touch-audit.ts) measures the real layout (nothing is listed
// by hand), so a control added later is covered the moment it exists. A fine
// pointer must keep the compact desktop geometry. The same audit runs against
// the compiled executable in tests/dashboard-browser.test.ts.
declare global {
  interface Window {
    crewplane: { route: { view: string; params: Record<string, string> } };
  }
}
const MINIMUM = TOUCH_MINIMUM;
const shots = process.env.CREWPLANE_SHOTS;
let browser: Browser;
let fixture: ViewsFixture;
let controlled: ReturnType<typeof createDashboard>;
let controlBase = "";
const controlToken = "44444444-4444-4444-8444-444444444444";

beforeAll(async () => {
  // A heartbeat that goes stale mid-test re-renders the overview under it.
  fixture = await buildViewsFixture({ staleHeartbeat: true });
  // Messages and an assignment, so the Messages thread, an open question and a
  // task with an owner exist alongside the fixture's traces and evidence.
  const ask = async (...args: string[]) =>
    (await coordination(args, fixture.root)) as unknown as { id: string };
  await ask(
    "assign",
    "--agent",
    "captain",
    "--task",
    "CP-101",
    "--owner",
    "builder",
    "--ref",
    "HEAD",
    "--text",
    "Synthetic brief",
  );
  const question = await ask(
    "send",
    "--agent",
    "builder",
    "--to",
    "captain",
    "--kind",
    "question",
    "--task",
    "CP-101",
    "--text",
    "Which synthetic API applies?",
  );
  await ask(
    "send",
    "--agent",
    "captain",
    "--to",
    "builder",
    "--kind",
    "answer",
    "--reply-to",
    question.id,
    "--task",
    "CP-101",
    "--text",
    "Use the synthetic read API.",
  );
  await ask(
    "send",
    "--agent",
    "builder",
    "--to",
    "captain",
    "--kind",
    "question",
    "--task",
    "CP-101",
    "--text",
    "Open synthetic decision needed",
  );
  controlled = createDashboard(fixture.root, {
    session: { token: fixture.session },
    controls: { token: controlToken },
    live: { intervalMs: 200 },
  });
  await new Promise<void>((done) => controlled.listen(0, "127.0.0.1", done));
  controlBase = `http://127.0.0.1:${(controlled.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
  if (shots) mkdirSync(shots, { recursive: true });
}, 90000);
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => controlled?.close(() => done()));
  await fixture?.stop();
});

async function open(
  options: {
    width?: number;
    height?: number | undefined;
    dark?: boolean | undefined;
    coarse?: boolean;
    base?: string | undefined;
    fragment?: string | undefined;
    prepare?: ((page: Page) => Promise<unknown>) | undefined;
  } = {},
) {
  const coarse = options.coarse ?? true;
  const context: BrowserContext = await browser.newContext({
    viewport: {
      width: options.width ?? 390,
      // Screenshots use a viewport as tall as the page: with isMobile a
      // fullPage capture drops the coarse-pointer and no-hover styles.
      height: options.height ?? (shots ? 2600 : 844),
    },
    colorScheme: options.dark ? "dark" : "light",
    hasTouch: coarse,
    isMobile: coarse,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  await trackLoads(page);
  page.setDefaultTimeout(10000);
  await page.addInitScript(trackClickListeners);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  await options.prepare?.(page);
  await page.goto(
    `${options.base ?? fixture.base}#${options.fragment ?? `token=${fixture.session}`}`,
  );
  await page.locator("#loading").waitFor({ state: "hidden", timeout: 15000 });
  return { page, errors, context };
}

const go = gotoRoute;
const noOverflow = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );

/** A 1000 task model stubbed into the real snapshot (cluster and focus controls). */
async function bigGraph(page: Page) {
  await page.route("**/api/events", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: "retry: 60000\n\n",
    }),
  );
  await page.route("**/api/snapshot", async (route) => {
    const response = await route.fetch();
    const real = (await response.json()) as Record<string, unknown>;
    const nodes = Array.from({ length: 1000 }, (_, i) => ({
      id: `T${i}`,
      kind: "task",
      label: `T${i}`,
      taskStatus: i % 50 === 0 ? "blocked" : "working",
      owner: `lane${i % 8}`,
      phase: String(i % 4),
    }));
    const edges = Array.from({ length: 999 }, (_, i) => [
      `T${i + 1}`,
      `T${i}`,
      0,
      "requires accepted",
      null,
      null,
      0,
    ]);
    const model = {
      version: 1,
      view: "dependencies",
      nodes,
      edges,
      hidden: { nodes: 0, edges: 0 },
      truncated: { nodes: 0, edges: 0 },
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...real,
        graphModels: { ...(real.graphModels as object), dependencies: model },
      }),
    });
  });
}

interface Scenario {
  name: string;
  hash?: string;
  /** Extra setup after the route is applied. */
  run?: (page: Page) => Promise<unknown>;
  /** Fewest controls the surface must show (a guard against measuring nothing). */
  min?: number;
  base?: "controls";
  prepare?: (page: Page) => Promise<unknown>;
}
const settle = settleView;
/** Opens the navigation where it is behind the menu button (phones). */
const menu = async (page: Page) => {
  const toggle = page.locator("#nav-toggle");
  if (await toggle.isVisible()) await toggle.click();
};
/** Opens every disclosure so the controls inside "How to read" notes are audited too. */
const openDisclosures = (page: Page) =>
  page.evaluate(() => {
    for (const node of document.querySelectorAll("details"))
      (node as HTMLDetailsElement).open = true;
  });
const SCENARIOS: Scenario[] = [
  {
    name: "overview",
    hash: "#/overview",
    run: async (page) => {
      await menu(page);
      await page.locator("#primary-nav a").first().waitFor();
    },
  },
  { name: "tasks list", hash: "#/tasks?layout=list" },
  { name: "tasks board", hash: "#/tasks?layout=board" },
  { name: "task detail", hash: "#/tasks?task=CP-101" },
  { name: "agents", hash: "#/agents" },
  { name: "agent detail", hash: "#/agents?agent=builder" },
  { name: "messages", hash: "#/messages" },
  {
    name: "message thread",
    hash: "#/messages?filter=all",
    run: async (page) => {
      await page.locator("#messages .message-rows a").first().click();
      await page.waitForFunction(() =>
        window.location.hash.includes("thread="),
      );
    },
  },
  {
    name: "runs",
    hash: "#/runs",
    run: async (page) => {
      await page.locator("#run-history .run-row").first().waitFor();
      await page.locator("#run-events li").first().waitFor();
    },
  },
  {
    name: "runs compare",
    hash: "#/runs",
    run: async (page) => {
      await page.locator("#run-history .run-row").first().waitFor();
      await page.locator("#run-events li").first().waitFor();
      await page.locator("#run-compare-toggle").click();
      await page.locator("#run-compare").waitFor({ state: "visible" });
    },
  },
  { name: "relationships", hash: "#/relationships" },
  {
    name: "relationships big graph",
    hash: "#/relationships?graph=dependencies",
    prepare: bigGraph,
    run: async (page) => {
      await page.locator("#graph-scale").waitFor();
      await page.locator("#graph-group").selectOption("owner");
      await page.waitForFunction(() =>
        window.location.hash.includes("group=owner"),
      );
      await page
        .locator(".relay-graph-nodes button[aria-expanded]")
        .first()
        .click();
    },
  },
  {
    name: "relationships focus",
    hash: "#/relationships?graph=dependencies&focus=T500&hops=2",
    prepare: bigGraph,
    run: async (page) => {
      await page.locator("#graph-focus-clear").waitFor({ state: "visible" });
    },
  },
  { name: "system", hash: "#/system" },
  { name: "setup", hash: "#/setup" },
  {
    name: "usage",
    hash: "#/usage",
    run: async (page) => {
      await page.locator("#usage-body h2").first().waitFor();
    },
  },
  { name: "evidence", hash: "#/evidence" },
  {
    name: "evidence lightbox",
    hash: "#/evidence",
    run: async (page) => {
      await page
        .locator(".evidence-card")
        .first()
        .getByRole("link", { name: /^View larger/ })
        .click();
      await page.locator("dialog.lightbox").waitFor({ state: "visible" });
    },
  },
  { name: "audit", hash: "#/audit" },
  { name: "audit detail", hash: "#/audit?seq=4" },
  {
    name: "command palette",
    hash: "#/overview",
    run: async (page) => {
      await menu(page);
      await page.locator("#palette-open").click();
      await page.locator("#palette").waitFor();
      await page.locator("#palette-input").fill("cp");
      await page.locator("#palette-list [role=option]").first().waitFor();
    },
  },
  {
    name: "shortcuts overlay",
    min: 2,
    hash: "#/overview",
    run: async (page) => {
      await page.keyboard.press("?");
      await page.locator("#shortcuts-dialog").waitFor({ state: "visible" });
    },
  },
  {
    name: "preferences",
    hash: "#/overview",
    run: async (page) => {
      await menu(page);
      await page.locator("#prefs-open").click();
      await page.locator("#preferences-dialog").waitFor({ state: "visible" });
    },
  },
  {
    name: "controls confirmation",
    min: 2,
    hash: "#/agents?agent=builder",
    base: "controls",
    run: async (page) => {
      await page
        .getByRole("button", { name: /^(Pause|Resume|Retry|Nudge)/ })
        .first()
        .click();
      await page.locator("dialog.control-dialog").waitFor({ state: "visible" });
    },
  },
];

interface PassOptions {
  width: number;
  height?: number;
  dark?: boolean;
  forced?: boolean;
  label: string;
}
interface PassReport {
  report: string;
  overflow: string[];
  errors: string[];
  exempt: string[];
  hitAreas: string[];
  measured: Record<string, number>;
}

/**
 * Audits every scenario at one viewport. A scenario that cannot be set up
 * fails the test with its name: nothing is skipped quietly.
 */
async function auditAll(options: PassOptions): Promise<PassReport> {
  const out: PassReport = {
    report: "",
    overflow: [],
    errors: [],
    exempt: [],
    hitAreas: [],
    measured: {},
  };
  const report: string[] = [];
  const forced = (page: Page) =>
    options.forced
      ? page.emulateMedia({ forcedColors: "active" })
      : Promise.resolve();
  // Scenarios sharing the plain fixture reuse one page; the stubbed and
  // controls ones each need their own, as they change the network.
  const shared = await open({
    width: options.width,
    height: options.height,
    dark: options.dark,
    prepare: forced,
  });
  const coarse = await shared.page.evaluate(() => ({
    pointer: matchMedia("(pointer: coarse)").matches,
    anyPointer: matchMedia("(any-pointer: coarse)").matches,
    hover: matchMedia("(hover: none)").matches,
    touch: navigator.maxTouchPoints > 0,
    width: window.innerWidth,
  }));
  expect(coarse).toEqual({
    pointer: true,
    anyPointer: true,
    hover: true,
    touch: true,
    width: options.width,
  });
  try {
    for (const scenario of SCENARIOS) {
      const own =
        scenario.prepare || scenario.base === "controls"
          ? await open({
              width: options.width,
              height: options.height,
              dark: options.dark,
              prepare: async (page) => {
                await forced(page);
                await scenario.prepare?.(page);
              },
              base: scenario.base === "controls" ? controlBase : undefined,
              fragment:
                scenario.base === "controls"
                  ? `token=${fixture.session}&controls=${controlToken}`
                  : undefined,
            })
          : shared;
      const { page } = own;
      try {
        if (scenario.hash) await go(page, scenario.hash);
        await settle(page);
        try {
          await scenario.run?.(page);
        } catch (error) {
          throw new Error(
            `${options.label}: "${scenario.name}" could not be set up: ${String(error)}`,
            { cause: error },
          );
        }
        await openDisclosures(page);
        await settle(page);
        const result = await page.evaluate(auditPage, MINIMUM);
        out.exempt.push(...result.exempt);
        out.hitAreas.push(...result.hitAreas);
        out.measured[scenario.name] = result.measured;
        if (hasProblems(result))
          report.push(`${scenario.name}\n${formatAudit(result)}`);
        else
          expect(result.measured, scenario.name).toBeGreaterThanOrEqual(
            scenario.min ?? 4,
          );
        if (!(await noOverflow(page))) out.overflow.push(scenario.name);
        if (shots && !options.forced)
          // A tall viewport, never fullPage: with isMobile a full-page capture
          // is laid out without the coarse-pointer and no-hover styles.
          await page.screenshot({
            path: join(
              shots,
              `${scenario.name.replace(/\s+/g, "-")}-${options.dark ? "dark" : "light"}-${options.width}.png`,
            ),
            fullPage: false,
          });
        // Close dialogs and menus so the next scenario audits only its own surface.
        await page.keyboard.press("Escape");
      } finally {
        if (own !== shared) {
          out.errors.push(...own.errors);
          await own.context.close();
        }
      }
    }
  } finally {
    out.errors.push(...shared.errors);
    await shared.context.close();
  }
  out.report = report.join("\n\n");
  return out;
}

const expectClean = (pass: PassReport) => {
  expect(pass.report).toBe("");
  expect(pass.overflow).toEqual([]);
  expect(pass.errors).toEqual([]);
  // The exact set of exemptions in the whole app: the graph svg, nothing else
  // (no "inline" exemption exists). The relationship scenarios must show it.
  expect([...new Set(pass.exempt)]).toEqual(ALLOWED_EXEMPTIONS);
  expect(unexpectedExemptions(pass.exempt)).toEqual([]);
  // The only pseudo-element hit area on a control is the task card's stretched
  // link; every control inside the card sits above it (checked by the audit).
  expect([...new Set(pass.hitAreas)]).toEqual([
    "a.card-link::after (stretched)",
  ]);
};

for (const dark of [false, true])
  it(`every control on every view and dialog is at least ${MINIMUM}px on a coarse pointer (390px, ${dark ? "dark" : "light"})`, async () => {
    expectClean(
      await auditAll({
        width: 390,
        dark,
        label: `390 ${dark ? "dark" : "light"}`,
      }),
    );
  }, 400000);

for (const dark of [false, true])
  it(`names that truncate inside a control still end in an ellipsis on a coarse pointer (390px, ${dark ? "dark" : "light"})`, async () => {
    // Every component that truncates (text-overflow or a line clamp) inside,
    // around or as a control is found from the computed style of the live DOM,
    // given a long synthetic name, and checked: ellipsis computed on a block
    // that overflows, an ellipsis really painted, still at least 44px tall.
    // Pages are measured clean (no menu or dialog over them).
    const { page, errors, context } = await open({ dark });
    const problems: string[] = [];
    const checked = new Set<string>();
    for (const hash of [
      "#/overview",
      "#/tasks?layout=list",
      "#/tasks?layout=board",
      "#/agents",
      "#/messages?filter=all",
      "#/runs",
      "#/relationships",
      "#/system",
      "#/setup",
      "#/usage",
      "#/evidence",
      "#/audit",
    ]) {
      await go(page, hash);
      await settle(page);
      await openDisclosures(page);
      const result = await checkTruncation(page);
      for (const line of result.problems)
        if (!problems.some((seen) => seen.endsWith(line)))
          problems.push(`${hash}: ${line}`);
      for (const name of result.checked) checked.add(name);
    }
    expect(problems).toEqual([]);
    for (const name of [
      "agent-glance-name",
      "agent-glance-task",
      "message-row-text",
    ])
      expect(
        [...checked].some((entry) => entry.includes(name)),
        `${name} was exercised (found: ${[...checked].join(", ")})`,
      ).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  }, 120000);

for (const [width, height] of [
  [768, 1024],
  [1024, 768],
] as const)
  it(`every control is at least ${MINIMUM}px on a coarse tablet (${width}px)`, async () => {
    expectClean(await auditAll({ width, height, label: `${width}` }));
  }, 400000);

it("keeps the 44px targets in forced colors on every view and dialog at 320px", async () => {
  expectClean(await auditAll({ width: 320, forced: true, label: "forced" }));
}, 400000);

it("keeps no horizontal overflow at 320px with a coarse pointer", async () => {
  const { page, errors, context } = await open({ width: 320 });
  const offenders: string[] = [];
  for (const hash of [
    "#/overview",
    "#/tasks?layout=list",
    "#/agents",
    "#/messages",
    "#/runs",
    "#/relationships",
    "#/system",
    "#/setup",
    "#/usage",
    "#/evidence",
    "#/audit",
  ]) {
    await go(page, hash);
    await settle(page);
    if (!(await noOverflow(page))) offenders.push(hash);
  }
  expect(offenders).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
}, 60000);

it("rejects any exemption except the graph svg (an inline exemption is a mutation the audit catches)", async () => {
  const { page, context } = await open();
  await go(page, "#/messages?filter=all");
  await page.locator("#messages .message-rows a").first().click();
  await page.waitForFunction(() => window.location.hash.includes("thread="));
  await settle(page);
  const clean = await page.evaluate(auditPage, MINIMUM);
  expect(unexpectedExemptions(clean.exempt)).toEqual([]);
  expect(clean.exemptionProblems).toEqual([]);
  // The reviewer's mutation: every link in the thread claims the inline
  // exemption (nothing uses it). The audit must refuse that.
  const marked = await page.evaluate(() => {
    let count = 0;
    for (const node of document.querySelectorAll(
      "#view-messages a[href], .thread a[href]",
    )) {
      (node as HTMLElement).dataset.touchExempt = "inline";
      count += 1;
    }
    return count;
  });
  expect(marked).toBeGreaterThan(0);
  const mutated = await page.evaluate(auditPage, MINIMUM);
  expect(mutated.exemptionProblems.length).toBe(marked);
  expect(hasProblems(mutated)).toBe(true);
  expect(unexpectedExemptions(mutated.exempt).length).toBeGreaterThan(0);
  expect(formatAudit(mutated)).toContain("bad exemptions");
  // "equivalent" on anything but the graph svg is refused as well.
  await page.evaluate(() => {
    for (const node of document.querySelectorAll("[data-touch-exempt]"))
      node.setAttribute("data-touch-exempt", "equivalent");
  });
  const wrongHost = await page.evaluate(auditPage, MINIMUM);
  expect(wrongHost.exemptionProblems.length).toBe(marked);
  await context.close();
}, 60000);

it("gives a control added later the 44px minimum without a new selector", async () => {
  const { page, errors, context } = await open();
  await go(page, "#/overview");
  await settle(page);
  // The reviewer's mutation: bare controls with no component class, inline
  // boxes included (min-width and min-height do nothing on those unless the
  // rule also makes them flex boxes).
  const added = await page.evaluate(() => {
    const host = document.createElement("section");
    host.id = "added-controls";
    const items = [
      '<label><input type="checkbox"> bare checkbox label</label>',
      '<label><input type="radio" name="added"> bare radio label</label>',
      '<span role="button" tabindex="0">span button</span>',
      '<em role="tab" tabindex="0">em tab</em>',
      '<span role="option" tabindex="0">span option</span>',
      '<span role="menuitem" tabindex="0">span menuitem</span>',
      '<span role="link" tabindex="0">span link</span>',
      '<div role="button" tabindex="0">div button</div>',
      "<details><summary>bare summary</summary>body</details>",
      '<a href="#/overview">bare link</a>',
      "<button>bare button</button>",
      '<select aria-label="bare select"><option>one</option></select>',
      '<input aria-label="bare input">',
      '<textarea aria-label="bare textarea"></textarea>',
    ];
    for (const html of items) {
      const row = document.createElement("div");
      row.style.margin = "10px 0";
      row.innerHTML = html;
      host.append(row);
    }
    document.querySelector("#view-overview")?.append(host);
    return items.length;
  });
  const result = await page.evaluate(auditPage, MINIMUM);
  const mine = result.offenders.filter((line) =>
    /bare|span|em tab|div/.test(line),
  );
  expect(mine).toEqual([]);
  expect(result.measured).toBeGreaterThanOrEqual(added);
  expect(result.overlaps).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
}, 60000);

it("taps a task card's owner link to the agent and the rest of the card to the task", async () => {
  const { page, errors, context } = await open();
  for (const layout of ["list", "board"]) {
    await go(page, `#/tasks?layout=${layout}`);
    const card = page.locator('.card[data-task-id="CP-101"]');
    await card.waitFor();
    const owner = card.locator("a.card-owner");
    // The board is rebuilt whenever a late read lands (config, controls,
    // snapshot), so a handle retained across awaits can be detached under
    // the test. Everything that needs a stable node (scroll, measure, hit
    // test) therefore runs in ONE page task on a freshly queried element, and
    // the tap itself is a Playwright action that re-resolves the locator.
    const probe = await page.evaluate(() => {
      const node = document.querySelector(
        '.card[data-task-id="CP-101"] a.card-owner',
      );
      if (!node) throw new Error("owner link is not rendered");
      node.scrollIntoView({ block: "center" });
      const rect = node.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return {
        width: rect.width,
        height: rect.height,
        // The point at the owner link's centre reaches the owner, not the stretched task link.
        reachesOwner: hit === node || node.contains(hit),
      };
    });
    expect(
      probe.height,
      `owner link height (${layout})`,
    ).toBeGreaterThanOrEqual(MINIMUM - 0.5);
    expect(probe.width, `owner link width (${layout})`).toBeGreaterThanOrEqual(
      MINIMUM - 0.5,
    );
    expect(probe.reachesOwner, `owner link hit (${layout})`).toBe(true);
    await owner.tap();
    await page.waitForFunction(() => window.crewplane.route.view === "agents");
    expect(
      await page.evaluate(() => window.crewplane.route.params.agent),
      layout,
    ).toBe("builder");
    await go(page, `#/tasks?layout=${layout}`);
    await card.waitFor();
    // The card body (a goal paragraph with no link of its own) opens the task.
    // (a real touch at its centre: the stretched link intercepts it by design,
    // which Playwright's own actionability check would refuse).
    const goal = await page.evaluate(() => {
      const node = document.querySelector(
        '.card[data-task-id="CP-101"] .card-goal',
      );
      if (!node) throw new Error("the card goal is not rendered");
      node.scrollIntoView({ block: "center" });
      const rect = node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.touchscreen.tap(goal.x, goal.y);
    await page.waitForFunction(
      () =>
        window.crewplane.route.view === "tasks" &&
        window.crewplane.route.params.task === "CP-101",
    );
  }
  expect(errors).toEqual([]);
  await context.close();
}, 60000);

/** Controls that were under 44px before the rule: they must stay compact at a fine pointer. */
const FORMER_OFFENDERS: Record<string, Record<string, string>> = {
  "#/overview": {
    brand: "a.brand",
    glance: "a.agent-glance-name",
    nav: "#primary-nav a",
  },
  "#/tasks?layout=list": { owner: "a.card-owner", cardLink: "a.card-link" },
  "#/runs": { runTag: "#run-summary .detail-tags a", search: "#run-search" },
};
it("leaves the fine-pointer geometry unchanged and the coarse rules inert", async () => {
  // The baseline is the stylesheet as it was before the touch rule
  // (tests/fixtures/dashboard-pre-touch.css, git show of the commit before the
  // slice): the same pages rendered with it and with the current stylesheet at
  // a fine pointer must put every interactive element in the same place and
  // size (+-1px), on three views. Refresh the fixture only when the desktop
  // layout is changed on purpose.
  const before = readFileSync(
    join(import.meta.dirname, "fixtures/dashboard-pre-touch.css"),
    "utf8",
  );
  const measure = async (baseline: boolean) => {
    const { page, errors, context } = await open({
      width: 1440,
      height: 900,
      coarse: false,
      prepare: async (target) => {
        if (baseline)
          await target.route("**/dashboard.css", (route) =>
            route.fulfill({ contentType: "text/css", body: before }),
          );
      },
    });
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(false);
    const sheet = await page.evaluate(() => {
      const rules: string[] = [];
      let coarseRules = 0;
      let inert = true;
      const visit = (list: CSSRuleList) => {
        for (const rule of list) {
          if (rule instanceof CSSMediaRule) {
            if (/pointer:\s*coarse|hover:\s*none/.test(rule.conditionText)) {
              coarseRules += rule.cssRules.length;
              if (matchMedia(rule.conditionText).matches) inert = false;
            }
            visit(rule.cssRules);
          } else rules.push(rule.cssText);
        }
      };
      for (const sheetItem of document.styleSheets) visit(sheetItem.cssRules);
      return {
        coarseRules,
        inert,
        hasWidgetRule: rules.some((text) => text.includes('[role="button"]')),
      };
    });
    const heights: Record<string, Record<string, number[]>> = {};
    const named: Record<string, number> = {};
    for (const hash of ["#/overview", "#/tasks?layout=list", "#/runs"]) {
      await go(page, hash);
      if (hash.includes("runs")) {
        await page.locator("#run-history .run-row").first().waitFor();
        // The selected run's timeline is read after the list; the links in
        // its summary change width until it has arrived.
        await page.locator("#run-events .timeline-row").first().waitFor();
      }
      await settle(page);
      for (const [name, selector] of Object.entries(
        FORMER_OFFENDERS[hash] ?? {},
      ))
        named[name] = await page
          .locator(selector)
          .first()
          .evaluate((node) => node.getBoundingClientRect().height);
      heights[hash] = await page.evaluate(() => {
        const found: Record<string, number[]> = {};
        const counts = new Map<string, number>();
        const selector =
          "a[href], button, summary, input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=option], [role=menuitem], [role=link]";
        for (const node of document.querySelectorAll(selector)) {
          if (!(node as HTMLElement).checkVisibility()) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width === 0) continue;
          const base = `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""}.${typeof node.className === "string" ? (node.className.split(" ")[0] ?? "") : ""}`;
          const nth = counts.get(base) ?? 0;
          counts.set(base, nth + 1);
          found[`${base}#${nth}`] = [
            rect.x,
            rect.y + window.scrollY,
            rect.width,
            rect.height,
          ];
        }
        return found;
      });
    }
    expect(errors).toEqual([]);
    await context.close();
    return { sheet, heights, named };
  };
  const current = await measure(false);
  const baseline = await measure(true);
  // The baseline really is the old stylesheet; the current one has the rules,
  // and none of them can match at a fine pointer.
  expect(baseline.sheet.hasWidgetRule).toBe(false);
  expect(current.sheet.hasWidgetRule).toBe(true);
  expect(current.sheet.coarseRules).toBeGreaterThan(10);
  expect(current.sheet.inert).toBe(true);
  const differences: string[] = [];
  let compared = 0;
  for (const hash of Object.keys(baseline.heights)) {
    const was = baseline.heights[hash] ?? {};
    const now = current.heights[hash] ?? {};
    expect(Object.keys(now), hash).toEqual(Object.keys(was));
    for (const [key, box] of Object.entries(was)) {
      compared += 1;
      const after = now[key] ?? [];
      if (
        box.some((value, index) => Math.abs(value - (after[index] ?? NaN)) > 1)
      )
        differences.push(
          `${hash} ${key} was ${box.map((v) => Math.round(v))} now ${after.map((v) => Math.round(v))}`,
        );
    }
  }
  expect(compared).toBeGreaterThan(40);
  expect(differences).toEqual([]);
  // The former offenders stay compact (below the 44px target).
  expect(Object.keys(current.named).sort()).toEqual(
    Object.values(FORMER_OFFENDERS)
      .flatMap((set) => Object.keys(set))
      .sort(),
  );
  for (const [name, value] of Object.entries(current.named))
    expect(value, name).toBeLessThan(40);
}, 120000);

it("shows a focus ring on the enlarged targets in light and dark", async () => {
  for (const dark of [false, true]) {
    const { page, errors, context } = await open({ dark });
    await go(page, "#/tasks?layout=list");
    await page.locator("#tasks .card").first().waitFor();
    await settle(page);
    const targets = [
      ["task-card-link", "#tasks .card-link"],
      ["task-card-owner", "#tasks a.card-owner"],
      ["layout-button", "#layout-board"],
      ["search-field", "#search"],
    ] as const;
    for (const [name, selector] of targets) {
      const target = page.locator(selector).first();
      await target.waitFor();
      await page.keyboard.press("Shift");
      await target.focus();
      const ring = await target.evaluate((node) => {
        const own = getComputedStyle(node);
        const card = node.closest(".card");
        const host = card ? getComputedStyle(card) : own;
        const visible = (style: CSSStyleDeclaration) =>
          style.outlineStyle !== "none" &&
          Number.parseFloat(style.outlineWidth) >= 2;
        return {
          focusVisible: node.matches(":focus-visible"),
          visible: visible(own) || visible(host),
          height: node.getBoundingClientRect().height,
        };
      });
      expect(ring.focusVisible, name).toBe(true);
      expect(ring.visible, `${name} ring (${dark ? "dark" : "light"})`).toBe(
        true,
      );
      expect(ring.height, name).toBeGreaterThanOrEqual(MINIMUM - 0.5);
      if (shots) {
        const box = await (name.startsWith("task-card")
          ? page.locator("#tasks .card").first()
          : target
        ).boundingBox();
        if (box)
          await page.screenshot({
            path: join(
              shots,
              `focus-${name}-${dark ? "dark" : "light"}-390.png`,
            ),
            clip: {
              x: Math.max(0, box.x - 8),
              y: Math.max(0, box.y - 8),
              width: Math.min(390 - Math.max(0, box.x - 8), box.width + 16),
              height: box.height + 16,
            },
          });
      }
    }
    expect(errors).toEqual([]);
    await context.close();
  }
}, 60000);
