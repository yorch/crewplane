import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTraceStore } from "../src/engine/operational-traces.ts";
import { discoverProject } from "../src/project.ts";
import { gotoRoute, settleView, trackLoads } from "./support/route.ts";
import { buildViewsFixture, type ViewsFixture } from "./views-fixture.ts";

// What the dashboard tells an operator, and that it neither goes stale nor
// loses their place: freshness, keyboard focus across updates, first-run and
// failure wording, dead ends, and layout at the sizes where they broke.
let browser: Browser;
let fixture: ViewsFixture;
let fresh: ViewsFixture;

beforeAll(async () => {
  [fixture, fresh] = await Promise.all([
    buildViewsFixture({ heartbeatMs: 200 }),
    buildViewsFixture({ noConfig: true, noEvidence: true, noState: true }),
  ]);
  browser = await chromium.launch();
}, 90000);
afterAll(async () => {
  await browser?.close();
  await fixture?.stop();
  await fresh?.stop();
});

type Json = Record<string, unknown>;
async function open(
  hash: string,
  options: {
    on?: ViewsFixture;
    width?: number;
    height?: number;
    scheme?: "light" | "dark";
    prepare?: (page: Page) => Promise<unknown>;
  } = {},
) {
  const target = options.on ?? fixture;
  const context = await browser.newContext({
    viewport: { width: options.width ?? 1440, height: options.height ?? 900 },
    colorScheme: options.scheme ?? "light",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await trackLoads(page);
  await options.prepare?.(page);
  await page.goto(`${target.base}#token=${target.session}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await gotoRoute(page, hash);
  await settleView(page);
  return page;
}
const close = (page: Page) => page.context().close();

/** Serves an edited snapshot; the stream is refused, so the page polls. */
const editSnapshot = (edit: (real: Json) => Json) => async (page: Page) => {
  await page.route("**/api/events", (route) => route.abort());
  await page.route("**/api/snapshot", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: edit(await response.json()) });
  });
};

const addTask = (id: string, owner: string) =>
  writeFileSync(
    join(fixture.root, `tickets/${id}.md`),
    `# ${id} — Synthetic work\nOwner: ${owner}.\nPhase: alpha\nGoal: Synthetic goal for ${id}\n`,
  );

it("relative times keep moving while the stream only sends heartbeats", async () => {
  const page = await open("#/agents?agent=builder");
  const started = page.locator("#agent-detail time").first();
  const at = String(await started.getAttribute("datetime"));
  await page.clock.setFixedTime(Date.parse(at) + 5 * 3600_000 + 1000);
  await page
    .locator("#agent-detail time")
    .filter({ hasText: "5h ago" })
    .first()
    .waitFor();
  await close(page);
});

it("a board update keeps keyboard focus on Close and on a link that appears more than once", async () => {
  addTask("CP-103", "builder");
  const page = await open("#/tasks?task=CP-101");
  const closeLink = page.locator("#task-detail .close-link");
  await closeLink.focus();
  addTask("CP-104", "worker");
  await page.locator("#view-tasks").getByText("CP-104").first().waitFor();
  expect(
    await page.evaluate(() => document.activeElement?.className),
  ).toContain("close-link");
  // Escape still closes the pane, which needs the focus to be inside it.
  await page.keyboard.press("Escape");
  // The address changes before the page applies it and returns focus to the
  // row that was open; focusing something else before that would be undone.
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("data-focus-key") === "task:CP-101",
  );

  const owners = page.locator('#view-tasks a[data-agent-link="builder"]');
  await page.locator("#view-tasks").getByText("CP-103").first().waitFor();
  expect(await owners.count()).toBeGreaterThan(1);
  await owners.nth(1).focus();
  addTask("CP-105", "worker");
  await page.locator("#view-tasks").getByText("CP-105").first().waitFor();
  expect(
    await owners.nth(1).evaluate((node) => node === document.activeElement),
  ).toBe(true);
  await close(page);
});

it("a run's whole timeline is loaded at once, not a page per refresh", async () => {
  const traces = await createTraceStore(
    join(discoverProject(fixture.root).store, "operational-traces"),
  );
  const runId = `${Date.now()}-00000000-0000-4000-8000-0000000000aa`;
  const writer = await traces.begin({
    runId,
    lane: "builder",
    task: "CP-101",
    harness: "codex",
  });
  for (let i = 0; i < 450; i++) await writer.emit({ kind: "assistant" });
  const requested: number[] = [];
  const page = await open("#/overview");
  page.on("request", (request) => {
    if (request.url().includes(runId)) requested.push(Date.now());
  });
  await gotoRoute(page, `#/runs?run=${runId}`);
  await page.waitForFunction(
    () => document.querySelectorAll("#run-events .timeline-row").length === 450,
  );
  // Five pages in one go; one page per 2.5s refresh would take ten seconds.
  expect(Number(requested[4]) - Number(requested[0])).toBeLessThan(2400);
  await close(page);
}, 60000);

it("the keyboard shortcut to a view keeps its filters, as the sidebar does", async () => {
  const page = await open("#/tasks?state=todo");
  await gotoRoute(page, "#/agents");
  await page.keyboard.press("g");
  await page.keyboard.press("t");
  await page.waitForFunction(
    () => window.location.hash === "#/tasks?state=todo",
  );
  await close(page);
});

it("says that no work will run while the supervisor is stopped, and how to start it", async () => {
  const stopped = (state: string, taskState: string) =>
    editSnapshot((real) => ({
      ...real,
      headless: { ...(real.headless as Json), state },
      tasks: (real.tasks as Json[]).map((task) => ({
        ...task,
        state: taskState,
      })),
    }));
  const row = "Supervisor is not running: no agent will start work";
  const page = await open("#/overview", {
    prepare: stopped("stopped", "assigned"),
  });
  await page.locator("#attention").getByText(row).click();
  await page.waitForFunction(() => window.location.hash === "#/system");
  await page.locator("#view-system").getByText("crewplane start").waitFor();
  await gotoRoute(page, "#/setup");
  await page.locator("#view-setup").getByText("crewplane start").waitFor();
  await close(page);

  // Stopping on purpose with nothing waiting is not a problem.
  const quiet = await open("#/overview", {
    prepare: stopped("stopped", "completed"),
  });
  expect(await quiet.getByText(row).count()).toBe(0);
  await close(quiet);
  const running = await open("#/system", {
    prepare: stopped("running", "assigned"),
  });
  expect(await running.getByText("crewplane start").count()).toBe(0);
  await close(running);
});

it("a new project is told nothing has happened yet, not that files are unreadable", async () => {
  const page = await open("#/overview", { on: fresh });
  await page
    .locator("#attention")
    .getByText("No configuration installed (CONFIG_MISSING)")
    .waitFor();
  await gotoRoute(page, "#/audit");
  await page.getByText("No commands yet.").waitFor();
  await gotoRoute(page, "#/usage");
  await page.getByText("No runs yet.").waitFor();
  const usage = page.locator("#view-usage");
  await usage.getByRole("link", { name: "Set up a configuration" }).waitFor();
  expect(await usage.locator("svg.chart").count()).toBe(0);
  await gotoRoute(page, "#/runs");
  await page.getByText("No runs recorded yet.").waitFor();
  for (const view of ["audit", "usage", "runs"]) {
    await gotoRoute(page, `#/${view}`);
    await settleView(page);
    expect(await page.locator(`#view-${view}`).textContent(), view).not.toMatch(
      /unreadable|could not be read|unavailable|safe native reload/,
    );
  }
  await close(page);
});

it("chart text keeps a readable size on a phone, and the peak label clears the plot", async () => {
  for (const width of [390, 1440]) {
    const page = await open("#/usage", { width });
    await page.locator("svg.chart").waitFor();
    const chart = await page.locator("svg.chart").evaluate((node) => {
      const svg = node as SVGSVGElement;
      const scale = svg.getScreenCTM()?.a ?? 0;
      const texts = [...svg.querySelectorAll("text")];
      const axis = texts.filter((text) => /^\d\d:00$/.test(text.textContent));
      const boxes = axis.map((text) => text.getBoundingClientRect());
      const peak = svg.querySelector(".chart-value");
      const highest = Math.min(
        ...[...svg.querySelectorAll(".chart-bar")].map(
          (bar) => bar.getBoundingClientRect().top,
        ),
      );
      return {
        sizes: texts.map(
          (text) => Number.parseFloat(getComputedStyle(text).fontSize) * scale,
        ),
        labels: axis.length,
        touching: boxes.some(
          (box, i) => i > 0 && box.left < (boxes[i - 1]?.right ?? 0),
        ),
        peakBottom: peak?.getBoundingClientRect().bottom ?? Infinity,
        highest,
      };
    });
    expect(Math.min(...chart.sizes), `${width}`).toBeGreaterThanOrEqual(9);
    expect(chart.labels).toBeGreaterThanOrEqual(4);
    expect(chart.touching).toBe(false);
    expect(chart.peakBottom).toBeLessThanOrEqual(chart.highest + 1);
    await close(page);
  }
});

it("the freshness line is fully visible and shows only the time today", async () => {
  const page = await open("#/overview");
  const line = page.locator("#connection-time");
  expect(await line.textContent()).toMatch(
    /^Checked \d{1,2}:\d\d:\d\d( [AP]M)? · live updates$/,
  );
  expect(
    await line.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await close(page);
});

it("a lost server is explained in words, with what to do next", async () => {
  const lost = await buildViewsFixture({ noEvidence: true });
  const page = await open("#/runs", { on: lost });
  await page.route("**/api/**", (route) => route.abort());
  await page.locator("#refresh").click();
  await page
    .locator("#error")
    .getByText(/Cannot reach the dashboard\..*crewplane dashboard/s)
    .waitFor();
  await page
    .locator("#view-runs")
    .getByText(/Cannot reach the dashboard/)
    .first()
    .waitFor();
  expect(await page.locator("body").textContent()).not.toContain(
    "Failed to fetch",
  );
  await close(page);
  await lost.stop();
}, 60000);

it("runs filtered to nothing say so and can be cleared", async () => {
  const page = await open("#/runs?task=ZZZ-1");
  await page.getByText("0 matching runs").waitFor();
  await page.getByText("No runs match these filters.").waitFor();
  expect(await page.getByText("No runs recorded yet").count()).toBe(0);
  await page
    .locator("#view-runs .toolbar")
    .getByRole("button", { name: "Clear filters" })
    .click();
  await page.locator("#run-history .run-row").first().waitFor();
  expect(await page.evaluate(() => window.location.hash)).not.toContain("ZZZ");
  await close(page);
});

it("on a phone an opened detail starts at the top, and Back brings the filters back", async () => {
  for (const [hash, view, pane] of [
    ["#/agents?agent=builder", "#view-agents", "#agent-detail"],
    ["#/tasks?task=CP-101", "#view-tasks", "#task-detail"],
  ] as const) {
    const page = await open(hash, { width: 390, height: 844 });
    const box = await page.locator(pane).boundingBox();
    expect(box?.y, hash).toBeLessThan(250);
    const toolbar = page.locator(`${view} .toolbar`).first();
    expect(await toolbar.isVisible()).toBe(false);
    await page.locator(`${pane} .close-link`).click();
    await toolbar.waitFor();
    await close(page);
  }
});

it("the agents table stays on one line per agent beside an open detail", async () => {
  const page = await open("#/agents?agent=builder", { width: 1180 });
  const heights = await page
    .locator("#view-agents tbody tr")
    .evaluateAll((rows) =>
      rows.map((row) => row.getBoundingClientRect().height),
    );
  expect(heights.length).toBeGreaterThan(1);
  expect(Math.max(...heights)).toBeLessThan(50);
  await close(page);
});

it("an assignment without a card leads somewhere useful", async () => {
  const page = await open("#/system", {
    prepare: editSnapshot((real) => ({
      ...real,
      orphanAssignments: [{ task: "OPS-601", assignment: { owner: "worker" } }],
    })),
  });
  await page.getByRole("link", { name: "OPS-601" }).click();
  const pane = page.locator("#task-detail");
  await pane
    .getByText("Assigned to worker, but it has no task card.")
    .waitFor();
  await pane.getByText("tickets/OPS-601.md").waitFor();
  await pane.getByRole("link", { name: "Messages" }).waitFor();
  await pane.getByRole("link", { name: "Agent worker" }).click();
  await page.waitForFunction(
    () => window.location.hash === "#/agents?agent=worker",
  );
  await close(page);
});

it("a thread the server cut short says that messages are missing", async () => {
  const id = "00000000-0000-4000-8000-00000000abcd";
  for (const hasMore of [true, false]) {
    const page = await open("#/overview", {
      prepare: (target) =>
        target.route("**/api/messages?thread=*", (route) =>
          route.fulfill({
            json: {
              messages: [
                {
                  id,
                  at: new Date().toISOString(),
                  type: "note",
                  from: "builder",
                  to: "captain",
                  text: "start of a very long thread",
                },
              ],
              hasMore,
            },
          }),
        ),
    });
    await gotoRoute(page, `#/messages?filter=all&thread=${id}`);
    const pane = page.locator("#thread-detail");
    await pane.getByText("start of a very long thread").waitFor();
    expect(await pane.getByText("This thread is truncated").count()).toBe(
      hasMore ? 1 : 0,
    );
    await close(page);
  }
});

it("control-log targets are links named by what they open", async () => {
  const page = await open("#/audit");
  const target = page
    .locator(".audit-table")
    .getByRole("link", { name: "builder", exact: true })
    .first();
  expect(await target.getAttribute("href")).toBe("#/agents?agent=builder");
  await close(page);
});

const focused = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

it("a comparison that brings nothing new keeps its tables, and the place in them", async () => {
  let reads = 0;
  const page = await open("#/runs", {
    prepare: async (p) => {
      p.on("request", (request) => {
        if (/\/api\/runs\/[^/]+$/.test(new URL(request.url()).pathname))
          reads += 1;
      });
    },
  });
  await page.locator("#run-events .timeline-row").first().waitFor();
  await page.locator("#run-compare-toggle").click();
  await page.locator("#run-compare-select").selectOption({ index: 1 });
  const table = page.locator("#run-compare-body .compare-scroll").first();
  await table.waitFor();
  await table.evaluate((node) => {
    node.dataset.kept = "yes";
    (node as HTMLElement).focus();
  });
  const before = reads;
  await expect
    .poll(() => reads, { timeout: 12000 })
    .toBeGreaterThan(before + 1);
  await settleView(page);
  expect(await table.getAttribute("data-kept")).toBe("yes");
  expect(
    await page.evaluate(() => document.activeElement?.className),
  ).toContain("compare-scroll");
  await close(page);
}, 30000);

it("a run that is gone is said once in its timeline, not as a failure of the list", async () => {
  const gone = "1794100000009-00000000-0000-4000-8000-0000000000ff";
  let reads = 0;
  let lists = 0;
  const page = await open(`#/runs?run=${gone}`, {
    prepare: async (p) => {
      p.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.endsWith(gone)) reads += 1;
        if (pathname === "/api/runs") lists += 1;
      });
    },
  });
  await page
    .locator("#run-events .timeline-empty")
    .filter({ hasText: "Selected run unavailable or no longer retained" })
    .waitFor();
  await expect.poll(() => lists, { timeout: 12000 }).toBeGreaterThan(2);
  expect(await page.locator("#runs-status").textContent()).toMatch(
    /^\d+ runs?/,
  );
  expect(reads).toBe(1);
  await close(page);
}, 30000);

it("keyboard focus moves to the title when the focused row leaves the list", async () => {
  let gone = false;
  const page = await open("#/tasks?layout=list", {
    prepare: editSnapshot((real) => ({
      ...real,
      tasks: gone
        ? (real.tasks as Json[]).filter((task) => task.id !== "CP-101")
        : real.tasks,
    })),
  });
  const row = page.locator("#view-tasks [data-focus-key='task:CP-101']");
  await row.focus();
  gone = true;
  await row.waitFor({ state: "detached", timeout: 15000 });
  await expect.poll(() => focused(page)).toBe("view-title");
  await close(page);
}, 30000);

const paused = (real: Json, change: Json) => {
  const headless = real.headless as Json;
  return {
    ...real,
    headless: {
      ...headless,
      held: [],
      instanceHeld: false,
      lanes: (headless.lanes as Json[]).map((lane) =>
        lane.lane === "builder"
          ? { ...lane, status: "paused", held: false, ...change }
          : lane,
      ),
    },
  };
};

it("a decision is asked once: its agent is not listed again as paused", async () => {
  const page = await open("#/overview", {
    prepare: editSnapshot((real) => ({
      ...paused(real, { pauseKind: "decision", reason: "Waits for you" }),
      decisions: [
        {
          lane: "builder",
          task: "CP-101",
          pauseId: "00000000-0000-4000-8000-000000000001",
          question: "May I change the schema?",
          questionTruncated: false,
          accepted: false,
        },
      ],
    })),
  });
  const attention = page.locator("#attention");
  await attention.getByText("May I change the schema?").waitFor();
  expect(await attention.getByText("builder is paused").count()).toBe(0);
  await close(page);
});

it("what a decision card says is not listed again, but anything it leaves out is", async () => {
  const asked = "May I change the schema? It needs a new column.";
  const question = (id: string, text: string) => ({
    id,
    kind: "question",
    from: "builder",
    to: "captain",
    task: "CP-101",
    text,
    at: new Date().toISOString(),
  });
  const board = (decisions: Json[]) =>
    editSnapshot((real) => ({
      ...paused(real, { pauseKind: "decision", reason: "Waits for you" }),
      tasks: (real.tasks as Json[]).map((task) =>
        task.id === "CP-101"
          ? { ...task, owner: "builder", state: "blocked" }
          : task,
      ),
      unanswered: [
        question("00000000-0000-4000-8000-00000000000a", asked),
        question(
          "00000000-0000-4000-8000-00000000000b",
          "May I change the schema? It drops a table.",
        ),
      ],
      decisions,
    }));
  const decision = {
    lane: "builder",
    task: "CP-101",
    pauseId: "00000000-0000-4000-8000-000000000001",
    question: `${asked}\n\nI recommend it.`,
    questionTruncated: false,
    accepted: false,
  };
  const rows = (page: Page) =>
    page.locator("#attention .attention-title").allTextContents();
  const shown = await open("#/overview", { prepare: board([decision]) });
  await shown.locator("#attention .decision-block").waitFor();
  const listed = await rows(shown);
  expect(listed).toContain("May I change the schema? It drops a table.");
  expect(listed).not.toContain(asked);
  expect(listed.some((title) => title.startsWith("CP-101"))).toBe(false);
  await close(shown);
  // Without the card, every row is back.
  const plain = await open("#/overview", { prepare: board([]) });
  await plain.locator("#attention").getByText(asked).waitFor();
  const all = await rows(plain);
  expect(all).toContain("builder is paused");
  expect(all.some((title) => title.startsWith("CP-101"))).toBe(true);
  await close(plain);
});

it("a stale watchdog check does not report its old findings as current", async () => {
  const page = await open("#/overview", {
    prepare: editSnapshot((real) => ({
      ...real,
      watchdog: {
        state: "stale",
        stale: true,
        checkedAt: "2026-11-01T00:00:00.000Z",
        nextCheck: "2026-11-01T00:03:00.000Z",
        codes: ["review-stalled"],
        unavailableSignals: [],
      },
    })),
  });
  await page
    .locator("#attention")
    .getByText("Watchdog check is stale")
    .waitFor();
  expect(await page.locator("#attention").textContent()).not.toContain(
    "review-stalled",
  );
  await gotoRoute(page, "#/system");
  const alerts = page.locator("#watchdog-alerts");
  await alerts.getByText("The watchdog is not running.").waitFor();
  expect(await alerts.textContent()).toContain("review-stalled");
  expect(await alerts.textContent()).not.toContain("keeps seeing");
  await close(page);
});

it("a state that cannot be read is no claim that nothing runs", async () => {
  const page = await open("#/overview", {
    prepare: editSnapshot((real) => ({
      ...real,
      headless: {
        ...(real.headless as Json),
        state: "unavailable",
        lanes: [],
        unsupervisedRuns: [],
      },
    })),
  });
  const tile = page
    .locator("#metrics .metric")
    .filter({ hasText: "Running processes" });
  expect(await tile.locator("strong").textContent()).toBe("–");
  await close(page);
});

it("a link to an agent nobody knows says so, not that a task names it", async () => {
  const page = await open("#/agents?agent=nobody");
  await page
    .locator("#agent-detail")
    .getByText("No agent of this name is known.")
    .waitFor();
  await close(page);
});

it("the graph says how complete it is on request, in words and without zeros", async () => {
  const page = await open("#/relationships");
  await page.locator(".relay-graph-nodes button").first().waitFor();
  const coverage = page.locator("#graph-coverage");
  expect(await coverage.isVisible()).toBe(false);
  await page.getByText("How complete is this graph?").click();
  expect(await coverage.textContent()).toMatch(
    // This board has no message, so there is no "0 of 0" to read.
    /^Agents included3 of 3$/,
  );
  const view = page.locator("#view-relationships");
  expect(await view.textContent()).not.toMatch(
    /Missing reference|: 0 nodes|metadata|Archived\/hidden/,
  );
  await page.locator("#graph-view").selectOption("dependencies");
  await coverage.getByText("None yet").waitFor();
  expect(await coverage.isVisible()).toBe(true);
  await close(page);
});
