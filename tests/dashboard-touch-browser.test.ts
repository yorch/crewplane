import { mkdirSync } from "node:fs";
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
import { buildViewsFixture, type ViewsFixture } from "./views-fixture.ts";

// The whole-app touch rule (docs/dashboard-design.md, "Touch targets"): with a
// coarse pointer every interactive control on every view and dialog is at
// least 44 x 44 CSS pixels, except the two documented exemptions that the page
// itself declares with data-touch-exempt. One shared audit measures the real
// layout (nothing is listed by hand), so a control added later is covered the
// moment it exists. A fine pointer must keep the compact desktop geometry.
declare global {
  interface Window {
    crewplane: { route: { view: string; params: Record<string, string> } };
  }
}
const MINIMUM = 44;
const shots = process.env.CREWPLANE_SHOTS;
let browser: Browser;
let fixture: ViewsFixture;
let controlled: ReturnType<typeof createDashboard>;
let controlBase = "";
const controlToken = "44444444-4444-4444-8444-444444444444";

beforeAll(async () => {
  fixture = await buildViewsFixture();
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

interface AuditResult {
  measured: number;
  exempt: number;
  offenders: string[];
  overlaps: string[];
  exemptionProblems: string[];
  focusableProblems: string[];
}

/**
 * Runs in the page. Measures every interactive element that is on screen and
 * returns the problems as plain strings (a selector path and a size), so a
 * failure names the control to fix.
 */
const auditPage = (minimum: number): AuditResult => {
  const selector = [
    "a[href]",
    "button",
    "summary",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "[role=button]",
    "[role=tab]",
    "[role=option]",
    "[role=menuitem]",
    "[role=link]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=switch]",
    "[data-node-id]",
    "[tabindex]:not([tabindex^='-'])",
  ].join(",");
  const widgetRoles = [
    "button",
    "tab",
    "option",
    "menuitem",
    "link",
    "checkbox",
    "radio",
    "switch",
  ];
  const native = ["A", "BUTTON", "SUMMARY", "INPUT", "SELECT", "TEXTAREA"];
  const path = (node: Element) => {
    const parts: string[] = [];
    let current: Element | null = node;
    while (current && parts.length < 4 && current.tagName !== "BODY") {
      const id = current.id ? `#${current.id}` : "";
      const classes =
        typeof current.className === "string"
          ? current.className.trim().split(/\s+/).filter(Boolean).slice(0, 2)
          : [];
      parts.unshift(
        `${current.tagName.toLowerCase()}${id}${classes.map((c) => `.${c}`).join("")}`,
      );
      if (id) break;
      current = current.parentElement;
    }
    const label = (node.getAttribute("aria-label") ?? node.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 28);
    return `${parts.join(" > ")} "${label}"`;
  };
  const shown = (node: Element) => {
    if (node.closest("[hidden], [inert], dialog:not([open])")) return false;
    return (node as HTMLElement).checkVisibility({
      visibilityProperty: true,
      contentVisibilityAuto: true,
    });
  };
  const result: AuditResult = {
    measured: 0,
    exempt: 0,
    offenders: [],
    overlaps: [],
    exemptionProblems: [],
    focusableProblems: [],
  };
  const boxes: Array<{
    node: Element;
    label: string;
    rect: { left: number; top: number; right: number; bottom: number };
    layer: Element | null;
  }> = [];
  // An open dialog covers the page: its controls are the only reachable ones.
  const open = document.querySelectorAll("dialog[open]");
  const inScope = (node: Element) =>
    open.length === 0 || [...open].some((dialog) => dialog.contains(node));
  // The part of a box a finger can reach: scroll containers clip it.
  const reachable = (node: Element, rect: DOMRect) => {
    let left = rect.left;
    let top = rect.top;
    let right = rect.right;
    let bottom = rect.bottom;
    for (
      let parent = node.parentElement;
      parent && parent !== document.documentElement;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible")
        continue;
      const box = parent.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      if (style.overflowY !== "visible") {
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
      }
    }
    return { left, top, right, bottom };
  };
  // Fixed and sticky bars float over scrolled content by design.
  const layerOf = (node: Element) => {
    for (let n: Element | null = node; n; n = n.parentElement) {
      const position = getComputedStyle(n).position;
      if (position === "fixed" || position === "sticky") return n;
    }
    return null;
  };
  for (const node of document.querySelectorAll(selector)) {
    if (!shown(node) || !inScope(node)) continue;
    const role = node.getAttribute("role") ?? "";
    const isWidget =
      native.includes(node.tagName) ||
      widgetRoles.includes(role) ||
      node.hasAttribute("data-node-id");
    if (!isWidget) {
      // Focusable only so the keyboard can scroll it: it must really scroll
      // (or be a table or list that a wrapper scrolls), never be a hidden
      // click target.
      const style = getComputedStyle(node);
      const scrolls =
        ["auto", "scroll"].includes(style.overflowX) ||
        ["auto", "scroll"].includes(style.overflowY);
      const frame = node.closest("[class*=scroll], [data-scroll-key]");
      if (!scrolls && !frame && !["TABLE", "OL", "UL"].includes(node.tagName))
        result.focusableProblems.push(path(node));
      continue;
    }
    let target: Element = node;
    if (
      node instanceof HTMLInputElement &&
      ["checkbox", "radio"].includes(node.type)
    ) {
      // A checkbox is hit through its label, the thing a finger lands on.
      const label = node.labels?.[0];
      if (label) target = label;
    }
    const rect = target.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const exemption = node.closest("[data-touch-exempt]");
    if (exemption) {
      result.exempt += 1;
      continue;
    }
    result.measured += 1;
    boxes.push({
      node: target,
      label: path(node),
      rect: reachable(target, rect),
      layer: layerOf(target),
    });
    if (rect.width < minimum - 0.5 || rect.height < minimum - 0.5)
      result.offenders.push(
        `${path(node)} ${Math.round(rect.width * 10) / 10}x${Math.round(rect.height * 10) / 10}`,
      );
  }
  // Adjacent targets must not share pixels: a finger on one must not be a
  // finger on the other (nested controls are a different defect, reported too).
  for (let a = 0; a < boxes.length; a++)
    for (let b = a + 1; b < boxes.length; b++) {
      const one = boxes[a];
      const two = boxes[b];
      if (!one || !two || one.node === two.node || one.layer !== two.layer)
        continue;
      const x =
        Math.min(one.rect.right, two.rect.right) -
        Math.max(one.rect.left, two.rect.left);
      const y =
        Math.min(one.rect.bottom, two.rect.bottom) -
        Math.max(one.rect.top, two.rect.top);
      if (x > 1 && y > 1)
        result.overlaps.push(`${one.label} overlaps ${two.label}`);
    }
  for (const node of document.querySelectorAll("[data-touch-exempt]")) {
    const kind = node.getAttribute("data-touch-exempt");
    if (kind === "inline") {
      const block = node.closest("p, li");
      const sentence = block
        ? (block.textContent ?? "").replace(node.textContent ?? "", "").trim()
        : "";
      if (node.tagName !== "A" || !block || sentence.length < 12)
        result.exemptionProblems.push(`inline: ${path(node)}`);
    } else if (kind === "equivalent") {
      const canvas = node.closest("svg");
      const list = node
        .closest(".relay-graph")
        ?.querySelector(".relay-graph-nodes button, .relay-graph-nodes a");
      if (!canvas || !list)
        result.exemptionProblems.push(`equivalent: ${path(node)}`);
    } else result.exemptionProblems.push(`unknown ${kind}: ${path(node)}`);
  }
  return result;
};

async function open(
  options: {
    width?: number;
    height?: number;
    dark?: boolean;
    coarse?: boolean;
    base?: string | undefined;
    fragment?: string | undefined;
    prepare?: ((page: Page) => Promise<unknown>) | undefined;
  } = {},
) {
  const coarse = options.coarse ?? true;
  const context: BrowserContext = await browser.newContext({
    viewport: { width: options.width ?? 390, height: options.height ?? 844 },
    colorScheme: options.dark ? "dark" : "light",
    hasTouch: coarse,
    isMobile: coarse,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  await options.prepare?.(page);
  await page.goto(
    `${options.base ?? fixture.base}#${options.fragment ?? `token=${fixture.session}`}`,
  );
  await page.locator("#loading").waitFor({ state: "hidden", timeout: 15000 });
  return { page, errors, context };
}

const KNOWN_VIEWS = [
  "overview",
  "tasks",
  "agents",
  "messages",
  "runs",
  "relationships",
  "system",
  "setup",
  "usage",
  "evidence",
  "audit",
];
const go = async (page: Page, hash: string) => {
  const name = /^#\/([a-z]+)/.exec(hash)?.[1] ?? "";
  const view = KNOWN_VIEWS.includes(name) ? name : "overview";
  await page.evaluate((value) => {
    window.location.hash = value;
  }, hash);
  await page.waitForFunction(
    (expected) => window.crewplane.route.view === expected,
    view,
  );
};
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
const settle = (page: Page) => page.waitForTimeout(500);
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
      await page.locator("#nav-toggle").click();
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
      await page.locator("#nav-toggle").click();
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
      await page.locator("#nav-toggle").click();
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

const failure = (result: AuditResult) =>
  [
    `${result.offenders.length} under ${MINIMUM}px:`,
    ...result.offenders.map((line) => `  ${line}`),
    ...(result.overlaps.length
      ? ["overlapping targets:", ...result.overlaps.map((l) => `  ${l}`)]
      : []),
    ...(result.exemptionProblems.length
      ? ["bad exemptions:", ...result.exemptionProblems.map((l) => `  ${l}`)]
      : []),
    ...(result.focusableProblems.length
      ? [
          "focusable non-widgets that do not scroll:",
          ...result.focusableProblems.map((l) => `  ${l}`),
        ]
      : []),
  ].join("\n");

for (const dark of [false, true])
  it(`every control on every view and dialog is at least ${MINIMUM}px on a coarse pointer (390px, ${dark ? "dark" : "light"})`, async () => {
    const report: string[] = [];
    const seenErrors: string[] = [];
    const overflow: string[] = [];
    // Scenarios sharing the plain fixture reuse one page; the stubbed and
    // controls ones each need their own, as they change the network.
    const shared = await open({ dark });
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
      width: 390,
    });
    for (const scenario of SCENARIOS) {
      const own =
        scenario.prepare || scenario.base === "controls"
          ? await open({
              dark,
              prepare: scenario.prepare,
              base: scenario.base === "controls" ? controlBase : undefined,
              fragment:
                scenario.base === "controls"
                  ? `token=${fixture.session}&controls=${controlToken}`
                  : undefined,
            })
          : shared;
      const { page } = own;
      if (scenario.hash) await go(page, scenario.hash);
      await settle(page);
      try {
        await scenario.run?.(page);
      } catch (error) {
        report.push(`${scenario.name}: could not set up (${String(error)})`);
        if (own !== shared) await own.context.close();
        continue;
      }
      await openDisclosures(page);
      await settle(page);
      const result = await page.evaluate(auditPage, MINIMUM);
      if (
        result.offenders.length ||
        result.overlaps.length ||
        result.exemptionProblems.length ||
        result.focusableProblems.length
      )
        report.push(`${scenario.name}\n${failure(result)}`);
      else
        expect(result.measured, scenario.name).toBeGreaterThanOrEqual(
          scenario.min ?? 4,
        );
      if (!(await noOverflow(page))) overflow.push(scenario.name);
      if (shots)
        await page.screenshot({
          path: join(
            shots,
            `${scenario.name.replace(/\s+/g, "-")}-${dark ? "dark" : "light"}-390.png`,
          ),
          fullPage: true,
        });
      // Close dialogs and menus so the next scenario audits only its own surface.
      await page.keyboard.press("Escape");
      if (own !== shared) {
        seenErrors.push(...own.errors);
        await own.context.close();
      }
    }
    seenErrors.push(...shared.errors);
    await shared.context.close();
    expect(report.join("\n\n")).toBe("");
    expect(overflow).toEqual([]);
    expect(seenErrors).toEqual([]);
  }, 240000);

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

it("only declares exemptions on inline links inside sentences, and keeps them minimal", async () => {
  const { page, context } = await open();
  const found: string[] = [];
  for (const scenario of SCENARIOS.filter(
    (item) => !item.prepare && !item.base,
  )) {
    if (scenario.hash) await go(page, scenario.hash);
    await settle(page);
    await scenario.run?.(page).catch(() => undefined);
    const result = await page.evaluate(auditPage, MINIMUM);
    found.push(...result.exemptionProblems);
    await page.keyboard.press("Escape");
  }
  expect(found).toEqual([]);
  await context.close();
}, 120000);

it("leaves the fine-pointer geometry compact and unchanged", async () => {
  const { page, errors, context } = await open({
    width: 1440,
    height: 900,
    coarse: false,
  });
  expect(
    await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
  ).toBe(false);
  // At a fine pointer the touch rule must not apply: the controls that were
  // under 44px before the rule keep the compact heights the desktop layout was
  // designed with (measured on the pre-change build).
  const compact = async (hash: string, selector: string) => {
    await go(page, hash);
    await page.locator(selector).first().waitFor();
    return page
      .locator(selector)
      .first()
      .evaluate((node) => node.getBoundingClientRect().height);
  };
  const heights = {
    brand: await compact("#/overview", "a.brand"),
    glance: await compact("#/overview", "a.agent-glance-name"),
    owner: await compact("#/tasks?layout=list", "a.card-owner"),
    cardLink: await compact("#/tasks?layout=list", "a.card-link"),
    runTag: await compact("#/runs", "#run-summary .detail-tags a"),
    nav: await compact("#/overview", "#primary-nav a"),
    search: await compact("#/runs", "#run-search"),
  };
  for (const [name, height] of Object.entries(heights))
    expect(height, name).toBeLessThan(40);
  expect(errors).toEqual([]);
  await context.close();
}, 60000);

it("keeps the 44px targets in forced colors and at 320px", async () => {
  const { page, errors, context } = await open({
    width: 320,
    prepare: (target) => target.emulateMedia({ forcedColors: "active" }),
  });
  const report: string[] = [];
  for (const hash of [
    "#/overview",
    "#/tasks?layout=list",
    "#/runs",
    "#/usage",
  ]) {
    await go(page, hash);
    await settle(page);
    await openDisclosures(page);
    const result = await page.evaluate(auditPage, MINIMUM);
    if (result.offenders.length || result.overlaps.length)
      report.push(`${hash}\n${failure(result)}`);
    if (!(await noOverflow(page))) report.push(`${hash} overflows`);
  }
  expect(report.join("\n")).toBe("");
  expect(errors).toEqual([]);
  await context.close();
}, 60000);
