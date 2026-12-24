import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { controlDirectory } from "../src/control.ts";
import { createTraceStore } from "../src/engine/operational-traces.ts";
import {
  failOnConsoleErrors,
  withoutInjectedFailures,
} from "./support/console-errors.ts";
import { noOverflow } from "./support/page.ts";
import { gotoRoute, settleView, trackLoads } from "./support/route.ts";
import {
  auditPage,
  checkTruncation,
  formatAudit,
  hasProblems,
  TOUCH_MINIMUM,
  trackClickListeners,
  unexpectedExemptions,
} from "./support/touch-audit.ts";

const bin = resolve("dist/crewplane");
const runId = "1794100000001-00000000-0000-4000-8000-000000000001";
const views = [
  "overview",
  "tasks",
  "agents",
  "messages",
  "runs",
  "relationships",
  "system",
];
let root = "";
let base = "";
let output = "";
let browser: Browser;
let child: ChildProcess | undefined;
let answeredQuestion = "";
let openQuestion = "";
const cli = (...args: string[]) =>
  execFileSync(bin, ["--project", root, ...args], {
    encoding: "utf8",
    env: { ...process.env, CREWPLANE_NO_AUTO_UPDATE: "1" },
  });
const agents = (...args: string[]) =>
  JSON.parse(cli("agents", ...args)) as { id: string };

beforeAll(async () => {
  root = await realpath(
    await mkdtemp(join(tmpdir(), "crewplane-dashboard-browser-")),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  cli("init");
  await writeFile(
    join(root, "crewplane.json"),
    JSON.stringify({
      version: 1,
      coordinator: "captain",
      reviewers: ["inspector"],
      tasksPath: "tickets",
    }),
  );
  await writeFile(join(root, "STATUS.md"), "Synthetic milestone M1 open\n");
  await mkdir(join(root, "tickets"));
  const cards: [string, string, string, string][] = [
    ["WEB-1", "custom-builder", "alpha", "Render the synthetic widget"],
    ["WEB-2", "captain", "alpha", "Resolve the synthetic blocker"],
    ["WEB-3", "custom-builder", "beta", "Plan the unassigned synthetic work"],
  ];
  for (const [id, owner, phase, goal] of cards)
    await writeFile(
      join(root, `tickets/${id}.md`),
      `# ${id} — ${goal}\nOwner: ${owner}.\nPhase: ${phase}\nGoal: ${goal}\n`,
    );
  git("add", ".");
  git("commit", "-qm", "test: initialize dashboard browser fixture");
  const configFile = join(root, "runtime.json");
  await writeFile(
    configFile,
    JSON.stringify({
      version: 1,
      root,
      binary: bin,
      allowedTasks: ["WEB-1", "WEB-2", "WEB-3"],
      maxParallel: 2,
      intervalSeconds: 5,
      maxRunMinutes: 10,
      maxRunsPerHour: 6,
      confirmedStoppedAt: new Date().toISOString(),
      lanes: {
        captain: { enabled: false },
        "custom-builder": { enabled: true, model: "configured-synth-model" },
      },
    }),
  );
  cli("configure", "--file", configFile);
  for (const [task, owner] of [
    ["WEB-1", "custom-builder"],
    ["WEB-2", "captain"],
  ] as const)
    agents(
      "assign",
      "--agent",
      "captain",
      "--task",
      task,
      "--owner",
      owner,
      "--ref",
      "HEAD",
      "--text",
      `Synthetic brief for ${task}`,
    );
  agents("claim", "--agent", "captain", "--task", "WEB-2");
  agents(
    "status",
    "--agent",
    "captain",
    "--task",
    "WEB-2",
    "--state",
    "blocked",
    "--text",
    "Synthetic blocker needs a decision",
  );
  answeredQuestion = agents(
    "send",
    "--agent",
    "custom-builder",
    "--to",
    "captain",
    "--kind",
    "question",
    "--task",
    "WEB-1",
    "--text",
    "Which synthetic API applies?",
  ).id;
  agents(
    "send",
    "--agent",
    "captain",
    "--to",
    "custom-builder",
    "--kind",
    "answer",
    "--reply-to",
    answeredQuestion,
    "--task",
    "WEB-1",
    "--text",
    "Use the synthetic read API.",
  );
  openQuestion = agents(
    "send",
    "--agent",
    "custom-builder",
    "--to",
    "captain",
    "--kind",
    "question",
    "--task",
    "WEB-1",
    "--text",
    "Open synthetic decision needed",
  ).id;
  agents(
    "send",
    "--agent",
    "captain",
    "--to",
    "all",
    "--kind",
    "update",
    "--text",
    "<img src=x onerror=window.pwned=true>",
  );
  const traces = await createTraceStore(
    join(root, ".crewplane-state/operational-traces"),
  );
  const writer = await traces.begin({
    runId,
    lane: "custom-builder",
    task: "WEB-1",
    harness: "codex",
  });
  await writer.emit({ kind: "started" });
  await writer.emit({ kind: "tool-start", tool: "read", status: "running" });
  await writer.finish("finished", "waiting");
  // A persisted observation with a real observed model; no process is started.
  const control = controlDirectory(root);
  await mkdir(control, { recursive: true, mode: 0o700 });
  await writeFile(
    join(control, "state.json"),
    JSON.stringify({
      version: 1,
      running: false,
      // Aged on purpose: a heartbeat stamped "now" turns the scheduling
      // observation of every task from "draining" to "unknown" 25 s later,
      // which re-renders the board under whatever the test is clicking.
      checkedAt: new Date(Date.now() - 3600000).toISOString(),
      pid: 1,
      draining: false,
      held: [],
      commands: [],
      notices: {},
      records: {
        "custom-builder:WEB-1": {
          key: "custom-builder:WEB-1",
          lane: "custom-builder",
          task: "WEB-1",
          cwd: root,
          harness: "codex",
          observedModel: "observed-synth-model",
          status: "idle",
          reason: "Synthetic idle observation",
          seen: [],
          runs: [],
          noProgress: 0,
          inputTokens: 0,
          outputTokens: 0,
        },
      },
    }),
  );
  const port = await new Promise<number>((done) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        done(typeof address === "object" && address ? address.port : 0),
      );
    });
  });
  base = `http://127.0.0.1:${port}/`;
  child = spawn(bin, ["--project", root, "dashboard", "--port", String(port)], {
    stdio: "pipe",
  });
  child.stdout?.on("data", (chunk) => {
    output += chunk.toString();
  });
  browser = await chromium.launch({ headless: true, chromiumSandbox: true });
}, 60000);

afterAll(async () => {
  await browser?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((done) =>
      child?.once("exit", () => done()),
    );
    child.kill("SIGTERM");
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}, 30000);

async function open(
  hash = "",
  width = 1440,
  setup?: (page: Page) => Promise<void>,
) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await trackLoads(page);
  await setup?.(page);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  const deadline = Date.now() + 10000;
  while (true) {
    // The printed URL carries the per-launch session as a #token fragment;
    // sessionStorage then serves later loads of the same page.
    const token = /#token=([A-Za-z0-9_-]+)/.exec(output)?.[1];
    try {
      if (!token) throw new Error("dashboard has not printed its URL yet");
      await page.goto(`${base}#token=${token}`);
      if (hash) {
        await page.goto(`${base}${hash}`);
        await page.reload();
      }
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
  // The session fragment is consumed and never stays in the visible URL.
  expect(page.url()).not.toContain("token");
  return { page, errors };
}
const title = (page: Page, text: string) =>
  page.locator("#view-title").filter({ hasText: text }).waitFor();
const hash = (page: Page) => page.evaluate(() => window.location.hash);
const visibleCards = (page: Page) =>
  page
    .locator("#tasks .card")
    .evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("data-task-id")),
    );
async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 10000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

it("routes deep links, active state, back/forward, refresh and bad hashes", async () => {
  const { page, errors } = await open("#/tasks?state=blocked");
  await title(page, "Tasks");
  await page.locator('#tasks .card[data-task-id="WEB-2"]').waitFor();
  expect(await visibleCards(page)).toEqual(["WEB-2"]);
  expect(await page.locator("#state").inputValue()).toBe("blocked");
  expect(
    await page.locator('a[data-nav="tasks"]').getAttribute("aria-current"),
  ).toBe("page");
  expect(await page.title()).toContain("Tasks");
  expect(await page.locator("#view-overview").isVisible()).toBe(false);

  await page.locator('a[data-nav="overview"]').click();
  await title(page, "Overview");
  expect(await hash(page)).toBe("#/overview");
  // Sidebar links remember filters without recreating the drill-down.
  expect(await page.locator('a[data-nav="tasks"]').getAttribute("href")).toBe(
    "#/tasks?state=blocked",
  );
  await page.goBack();
  await title(page, "Tasks");
  expect(await page.locator("#state").inputValue()).toBe("blocked");
  await page.goForward();
  await title(page, "Overview");
  await page.goBack();
  await title(page, "Tasks");

  await page.reload();
  await page.locator('#tasks .card[data-task-id="WEB-2"]').waitFor();
  expect(await visibleCards(page)).toEqual(["WEB-2"]);

  for (const bad of ["#/nope", "#/__proto__", "#main", "#/tasks?q=%E0%A4%A"]) {
    await page.goto(`${base}${bad}`);
    await page.locator("#view-title").waitFor();
  }
  await title(page, "Tasks");
  expect(await hash(page)).toBe("#/tasks?q=%E0%A4%A");
  await page.goto(`${base}#/nope`);
  await title(page, "Overview");
  expect(await hash(page)).toBe("#/overview");
  expect(errors).toEqual([]);
  await page.close();
}, 45000);

it("cross-navigates from overview metrics through threads, tasks, agents and runs", async () => {
  const { page, errors } = await open("#/overview");
  await title(page, "Overview");
  await page.locator('#attention a:has-text("WEB-2")').first().waitFor();
  await settleView(page);
  await page.locator('a.metric[href="#/messages?filter=open"]').click();
  await title(page, "Messages");
  const openRow = page.locator(`[data-message-id="${openQuestion}"]`);
  await openRow.waitFor();
  expect(
    await page.locator(`[data-message-id="${answeredQuestion}"]`).count(),
  ).toBe(0);
  await settleView(page);
  await openRow.click();
  await page
    .locator("#thread-detail")
    .filter({ hasText: "Open synthetic decision needed" })
    .waitFor();

  await page.goto(`${base}#/messages?filter=all&thread=${answeredQuestion}`);
  const thread = page.locator("#thread-detail");
  await thread.filter({ hasText: "Use the synthetic read API." }).waitFor();
  expect(await thread.textContent()).toContain("Which synthetic API applies?");
  await page.locator(`#message-${answeredQuestion}`).waitFor();

  await settleView(page);
  await thread.locator('a[href="#/tasks?task=WEB-1"]').click();
  await title(page, "Tasks");
  const detail = page.locator("#task-detail");
  await detail.filter({ hasText: "Render the synthetic widget" }).waitFor();
  await settleView(page);
  await detail.locator('a[data-agent-link="custom-builder"]').first().click();
  await title(page, "Agents");
  await page
    .locator("#agent-detail")
    .filter({ hasText: "custom-builder" })
    .waitFor();

  await page.goto(`${base}#/tasks?task=WEB-1`);
  await settleView(page);
  await detail.locator('a[href="#/runs?task=WEB-1"]').click();
  await title(page, "Runs");
  expect(await page.locator("#run-task").inputValue()).toBe("WEB-1");
  await page.locator(`[data-run-id="${runId}"]`).waitFor();
  const events = page.locator("#run-events");
  await events.filter({ hasText: "Native run started" }).waitFor();
  expect(await page.locator("#view-runs").textContent()).toContain(
    "Raw stdout/stderr, private reasoning and unclassified model/tool text are omitted",
  );
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { copied: string }).copied = text;
        },
      },
    });
  });
  await page.locator("#run-copy").click();
  const copied = await page.evaluate(
    () => (window as unknown as { copied?: string }).copied ?? "",
  );
  expect(copied).toContain("Native run started");
  expect(copied).toContain("· read");
  expect(errors).toEqual([]);
  await page.close();
}, 45000);

it("filters tasks, opens drill-down, and keeps configured and observed models distinct", async () => {
  const { page, errors } = await open("#/tasks");
  await title(page, "Tasks");
  await page.locator("#tasks .card").first().waitFor();
  expect(await visibleCards(page)).toEqual(["WEB-3", "WEB-1", "WEB-2"]);
  await page.locator("#agent").selectOption("custom-builder");
  expect((await visibleCards(page)).sort()).toEqual(["WEB-1", "WEB-3"]);
  expect(await hash(page)).toContain("agent=custom-builder");
  await page.locator("#search").fill("unassigned");
  expect(await visibleCards(page)).toEqual(["WEB-3"]);
  expect(await page.locator("#task-count").textContent()).toBe("1 of 3 tasks");
  await page.locator("#search").fill("no-such-synthetic-task");
  await page
    .locator("#tasks")
    .filter({ hasText: "No tasks match these filters." })
    .waitFor();
  await page.locator("#tasks-clear").click();
  expect((await visibleCards(page)).length).toBe(3);
  expect(await page.locator("#agent").inputValue()).toBe("");

  await page.locator("#layout-list").click();
  expect(await page.locator("#tasks.is-list").count()).toBe(1);
  await page.locator("#layout-board").click();
  await page.locator('#tasks .card[data-task-id="WEB-2"] .card-link').click();
  const detail = page.locator("#task-detail");
  await detail
    .filter({ hasText: "Synthetic blocker needs a decision" })
    .waitFor();
  expect(await hash(page)).toContain("task=WEB-2");
  await page.goBack();
  await until(async () => !(await detail.isVisible()), "detail closes on back");

  await page.goto(`${base}#/agents`);
  await title(page, "Agents");
  const builder = page.locator('[data-lane="custom-builder"]').last();
  await builder.waitFor();
  const text = (field: string, row = builder) =>
    row.locator(`[data-field="${field}"]`).first().textContent();
  expect(await text("configured-model")).toContain("configured-synth-model");
  expect(await text("configured-model")).toContain("Configured");
  expect(await text("observed-model")).toContain("observed-synth-model");
  expect(await text("observed-model")).toContain("Observed");
  const captain = page.locator('[data-lane="captain"]').last();
  expect(await text("observed-model", captain)).toContain("Not recorded");
  expect(await builder.textContent()).toContain("Idle");
  expect(await builder.textContent()).toContain("Assigned");
  await builder.locator(".agent-name").click();
  const agentDetail = page.locator("#agent-detail");
  await agentDetail.filter({ hasText: "Recorded usage" }).waitFor();
  expect(await agentDetail.textContent()).toContain("not billing totals");
  expect(await agentDetail.textContent()).toContain("unknown");
  expect(errors).toEqual([]);
  await page.close();
}, 45000);

it("fits every breakpoint and offers a usable compact navigation", async () => {
  const { page, errors } = await open("#/overview");
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const view of views) {
      await page.goto(`${base}#/${view}`);
      await page.locator(`#view-${view}`).waitFor();
      expect(await noOverflow(page)).toBe(true);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}#/overview`);
  await page.locator("#view-overview").waitFor();
  const agentsLink = page.locator('a[data-nav="agents"]');
  expect(await agentsLink.isVisible()).toBe(false);
  await page.locator("#nav-toggle").click();
  expect(await page.locator("#nav-toggle").getAttribute("aria-expanded")).toBe(
    "true",
  );
  await agentsLink.click();
  await title(page, "Agents");
  expect(await agentsLink.isVisible()).toBe(false);
  await page.goto(`${base}#/tasks`);
  await page.locator("#view-tasks").waitFor();
  await page.locator('#tasks .card[data-task-id="WEB-1"] .card-link').click();
  const detail = page.locator("#task-detail");
  await detail.locator("h2").waitFor();
  expect(await page.locator("#tasks").isVisible()).toBe(false);
  expect(await noOverflow(page)).toBe(true);
  await detail.locator("[data-close-detail]").click();
  await page.locator('#tasks .card[data-task-id="WEB-1"]').waitFor();
  expect(errors).toEqual([]);
  await page.close();
}, 60000);

it("preserves filters, focus and disclosure across polls and reports staleness", async () => {
  const { page, errors } = await open("#/tasks?task=WEB-1&q=synthetic");
  await title(page, "Tasks");
  const pane = page.locator("#task-detail");
  await pane.locator("details.disclosure > summary").first().click();
  const openCount = () => pane.locator("details[open]").count();
  expect(await openCount()).toBe(1);
  await page.locator("#search").focus();
  agents(
    "send",
    "--agent",
    "captain",
    "--to",
    "all",
    "--kind",
    "update",
    "--text",
    "Poll trigger synthetic update",
  );
  await page.waitForTimeout(5500);
  expect(await page.locator("#search").inputValue()).toBe("synthetic");
  expect(
    await page
      .locator("#search")
      .evaluate((node) => document.activeElement === node),
  ).toBe(true);
  expect(await openCount()).toBe(1);
  expect(await hash(page)).toContain("q=synthetic");
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);

  await page.goto(`${base}#/messages?filter=all`);
  const hostile = page
    .locator("#messages")
    .filter({ hasText: "<img src=x onerror=window.pwned=true>" });
  await hostile.waitFor();
  expect(await page.locator("#messages img").count()).toBe(0);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);

  await page.route("**/api/snapshot", (route) => route.abort());
  await page.locator("#refresh").click();
  await page
    .locator("#connection")
    .filter({ hasText: "Disconnected" })
    .waitFor();
  const banner = page.locator("#error");
  await banner.filter({ hasText: "Showing the last snapshot" }).waitFor();
  expect(await hostile.isVisible()).toBe(true);
  await page.unroute("**/api/snapshot");
  // The banner's own action; focus is not lost when the banner goes.
  await page.getByRole("button", { name: "Retry now" }).click();
  await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
  expect(await banner.isVisible()).toBe(false);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe(
    "view-title",
  );
  expect(withoutInjectedFailures(errors)).toEqual([]); // the aborts are this test's own
  await page.close();
}, 45000);

it("pages retained runs beyond two pages and keeps incremental events unique during polling", async () => {
  const { page, errors } = await open();
  const ids = Array.from(
    { length: 41 },
    (_, i) => `${1794100000100 - i}-00000000-0000-4000-8000-000000000001`,
  );
  const requests: string[] = [];
  let tailRequests = 0;
  await page.route("**/api/runs**", async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.slice("/api/runs/".length);
    const meta = (runId: string) => ({
      version: 1,
      runId,
      lane: "custom-builder",
      task: "WEB-1",
      harness: "codex",
      sessionId: null,
      startedAt: "2026-11-08T00:00:00Z",
      status: "finished",
      events: 1,
      bytes: 100,
      truncated: false,
      omitted: 0,
      finalState: "waiting",
    });
    if (url.pathname === "/api/runs") {
      const before = url.searchParams.get("before");
      requests.push(before ?? "latest");
      const start = before ? ids.indexOf(before) + 1 : 0;
      const rows = ids.slice(start, start + 20);
      await route.fulfill({
        json: {
          runs: rows.map(meta),
          nextCursor: rows.length === 20 ? rows.at(-1) : null,
          incomplete: false,
        },
      });
    } else {
      tailRequests++;
      const after = Number(url.searchParams.get("after") ?? 0);
      await new Promise((resolve) => setTimeout(resolve, 80));
      await route.fulfill({
        json: {
          meta: meta(id),
          events:
            after === 0
              ? [
                  {
                    sequence: 1,
                    at: "2026-11-08T00:00:01Z",
                    channel: "system",
                    kind: "finished",
                    message: "Synthetic run completed",
                    tool: null,
                    status: "finished",
                    model: null,
                    effort: null,
                    inputTokens: null,
                    outputTokens: null,
                    durationMs: null,
                  },
                ]
              : [],
          nextCursor: 1,
          incomplete: false,
        },
      });
    }
  });
  await page.locator('[data-nav="runs"]').click();
  await until(
    async () => (await page.locator("#run-history .run-row").count()) === 20,
    "first run page",
  );
  await page.locator("#run-more").click();
  await until(
    async () => (await page.locator("#run-history .run-row").count()) === 40,
    "second run page",
  );
  await page.locator("#run-more").click();
  await until(
    async () => (await page.locator("#run-history .run-row").count()) === 41,
    "third run page",
  );
  // The automatically selected newest run is reflected in the URL.
  expect(await hash(page)).toContain(`run=${ids[0]}`);
  expect(requests).toContain(ids[19]);
  expect(requests).toContain(ids[39]);
  expect(await page.locator("#run-more").isDisabled()).toBe(true);
  await until(async () => tailRequests >= 2, "incremental tail poll");
  expect(await page.locator('#run-events [data-sequence="1"]').count()).toBe(1);
  expect(await page.locator("#run-events").textContent()).toContain(
    "Synthetic run completed",
  );
  // Timeline times are the local day and clock to the second, with a machine
  // value; the run's own start is written by the shared formatter.
  const local = (await page.evaluate(`(() => {
    const at = new Date("2026-11-08T00:00:01Z");
    const day = at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return day + " " + at.toTimeString().slice(0, 8);
  })()`)) as string;
  const stamp = page.locator("#run-events time").first();
  expect(await stamp.textContent()).toBe(local);
  const started = (await page.evaluate(
    `window.crewplane.formatTime(document.querySelector("#run-history time").dateTime)`,
  )) as string;
  expect(await page.locator("#run-summary").textContent()).toContain(started);
  expect(await stamp.getAttribute("datetime")).toBe("2026-11-08T00:00:01.000Z");
  expect(errors).toEqual([]);
  await page.close();
}, 30000);

it("adopts a fresh session fragment in the same tab, in every accepted form, without leaving it in the URL", async () => {
  const { page } = await open();
  const token = /#token=([A-Za-z0-9_-]+)/.exec(output)?.[1] ?? "";
  for (const fragment of [
    `#token=${token}`,
    `#/tasks&token=${token}`,
    `#/tasks?q=x&token=${token}`,
    `#/tasks?token=${token}`,
  ]) {
    // A stale session first: polls fail until the printed URL is reopened.
    await page.evaluate(() =>
      window.sessionStorage.setItem("crewplane-session", "x".repeat(43)),
    );
    await page.reload();
    await page
      .locator("#error")
      .filter({ hasText: "Session missing or expired" })
      .waitFor();
    // Hash-only navigation: no reload happens, the token must still be adopted.
    await page.goto(`${base}${fragment}`);
    await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
    expect(page.url()).not.toContain("token");
    if (fragment.includes("tasks")) expect(page.url()).toContain("#/tasks");
  }
  await page.close();
});

it("uses plain status labels with stable filter values and readable exact times", async () => {
  const { page, errors } = await open("#/tasks");
  await title(page, "Tasks");
  const options = await page
    .locator("#state option")
    .evaluateAll((nodes) =>
      nodes.map((node) => [
        (node as HTMLOptionElement).value,
        node.textContent,
      ]),
    );
  expect(options).toContainEqual(["attention", "Blocked or awaiting review"]);
  expect(options).toContainEqual(["review", "Awaiting review"]);
  expect(options).toContainEqual(["completed", "Completed"]);
  expect(JSON.stringify(options)).not.toMatch(/Needs decision|disposition/);
  await page.goto(`${base}#/overview`);
  await title(page, "Overview");
  // The Overview counts each state by itself, in the same plain words.
  const counts = await page.locator("#metrics").textContent();
  expect(counts).toContain("Blocked");
  expect(counts).toContain("Awaiting review");
  expect(counts).not.toMatch(/Needs decision|disposition/);
  // Exact time is real text, not only a tooltip.
  await page.goto(`${base}#/tasks?task=WEB-1`);
  await page.locator("#task-detail time .time-exact").first().waitFor({
    state: "attached",
  });
  const [text, iso] = await page
    .locator("#task-detail time")
    .first()
    .evaluate((node) => [node.textContent, node.getAttribute("datetime")]);
  expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(text).toMatch(/\(.*\d.*\)/);
  expect(errors).toEqual([]);
  await page.close();
}, 30000);

it("reports an unknown run id and describes broadcast filtering without renaming the control", async () => {
  const { page, errors } = await open("#/runs?run=not-a-run");
  await page.locator('#run-events:has-text("Unknown run id")').waitFor();
  await page.goto(`${base}#/messages`);
  await title(page, "Messages");
  // The accessible name stays "Agent"; the broadcast note is a description.
  expect(
    await page.getByRole("combobox", { name: "Agent", exact: true }).count(),
  ).toBeGreaterThan(0);
  const described = await page.locator("#message-agent").evaluate((select) => {
    const id = select.getAttribute("aria-describedby") ?? "";
    return document.getElementById(id)?.textContent ?? "";
  });
  expect(described).toContain("Also shows messages sent to everyone");
  expect(errors).toEqual([]);
  await page.close();
}, 30000);

it("resets the older-messages limit when message filters change", async () => {
  // Polling only: the live stream would later deliver the real board over the
  // stubbed snapshot below.
  const { page, errors } = await open(
    "#/messages?filter=all",
    1440,
    async (page) => {
      await page.route("**/api/events", (route) => route.abort());
    },
  );
  await page.route("**/api/snapshot", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const template = body.messages[0];
    for (let index = 0; index < 250; index++)
      body.messages.push({
        ...template,
        id: `bulk-${index}`,
        text: `bulkmessage ${index}`,
        task: null,
      });
    await route.fulfill({ response, json: body });
  });
  await page.locator("#refresh").click();
  const rows = () => page.locator("#messages .message-row").count();
  await until(async () => (await rows()) === 100, "first 100 rows");
  await page.getByRole("button", { name: "Show older messages" }).click();
  await until(async () => (await rows()) === 200, "200 rows after show more");
  await page.locator("#message-search").fill("bulkmessage");
  await until(async () => (await rows()) === 100, "limit reset to 100");
  expect(withoutInjectedFailures(errors)).toEqual([]); // the aborts are this test's own
  await page.close();
}, 30000);

it("does not turn the detail pane into a nested scroll box below 1100px", async () => {
  const { page, errors } = await open("#/tasks?task=WEB-2", 1000);
  await page.locator("#task-detail").waitFor({ state: "visible" });
  const pane = await page.locator("#task-detail").evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      maxHeight: style.maxHeight,
      position: style.position,
      overflows: node.scrollHeight > node.clientHeight + 1,
    };
  });
  expect(pane.maxHeight).toBe("none");
  expect(pane.position).toBe("static");
  expect(pane.overflows).toBe(false);
  expect(errors).toEqual([]);
  await page.close();
}, 30000);

it("keeps selected state visible in forced colors and fits with a coarse pointer without overflow (target sizes: dashboard-touch-browser.test.ts)", async () => {
  const { page, errors } = await open("#/tasks?task=WEB-2&layout=board");
  await page.locator("#tasks .card.is-selected").waitFor();
  await page.emulateMedia({ forcedColors: "active" });
  const outline = await page
    .locator("#tasks .card.is-selected")
    .evaluate((node) => getComputedStyle(node).outlineStyle);
  expect(outline).not.toBe("none");
  await page.close();
  const context = await browser.newContext({
    viewport: { width: 390, height: 800 },
    hasTouch: true,
    isMobile: true,
  });
  const touch = await context.newPage();
  const touchErrors: string[] = [];
  failOnConsoleErrors(touch, touchErrors);
  // A new context has no sessionStorage: adopt the per-launch session first.
  const sessionToken = /#token=([A-Za-z0-9_-]+)/.exec(output)?.[1] ?? "";
  await touch.goto(`${base}#token=${sessionToken}`);
  await touch.locator("#connection").filter({ hasText: "Live" }).waitFor();
  const titles: Record<string, string> = {
    overview: "Overview",
    tasks: "Tasks",
    agents: "Agents",
    messages: "Messages",
    runs: "Runs",
    relationships: "Relationships",
    system: "System",
  };
  for (const width of [320, 390, 1024, 1440]) {
    await touch.setViewportSize({ width, height: 900 });
    for (const view of views) {
      await touch.goto(`${base}#/${view}`);
      await touch
        .locator("#view-title")
        .filter({ hasText: titles[view] ?? view })
        .waitFor();
      await touch.locator(`#view-${view}:not([hidden])`).waitFor();
      expect(await noOverflow(touch), `${view} at ${width}`).toBe(true);
    }
  }
  expect(touchErrors).toEqual([]);
  await context.close();
  expect(errors).toEqual([]);
}, 60000);

it("meets the 44px touch target on every view and detail of the compiled executable at 390px with a coarse pointer", async () => {
  // The same shared audit as tests/dashboard-touch-browser.test.ts (source
  // execution, synthetic fixture), here against dist/crewplane and this
  // fixture (WEB tasks, reviewers, STATUS.md), so the compiled assets are
  // proven too.
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await trackLoads(page);
  await page.addInitScript(trackClickListeners);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  const sessionToken = /#token=([A-Za-z0-9_-]+)/.exec(output)?.[1] ?? "";
  await page.goto(`${base}#token=${sessionToken}`);
  await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
  expect(
    await page.evaluate(() => [
      matchMedia("(pointer: coarse)").matches,
      matchMedia("(hover: none)").matches,
      window.innerWidth,
    ]),
  ).toEqual([true, true, 390]);
  const visit = async (target: string) => {
    await gotoRoute(page, target);
    await settleView(page);
  };
  const states: Array<[string, () => Promise<unknown>]> = [];
  for (const target of [
    "#/overview",
    "#/tasks?layout=list",
    "#/tasks?layout=board",
    "#/tasks?task=WEB-2",
    "#/agents",
    "#/agents?agent=custom-builder",
    "#/messages",
    "#/runs",
    "#/relationships",
    "#/system",
    "#/setup",
    "#/usage",
    "#/evidence",
    "#/audit",
  ])
    states.push([target, () => visit(target)]);
  states.push([
    "message thread",
    async () => {
      await visit("#/messages?filter=all");
      await page.locator("#messages .message-rows a").first().click();
      await page.waitForFunction(() =>
        window.location.hash.includes("thread="),
      );
    },
  ]);
  states.push([
    "menu and command palette",
    async () => {
      await visit("#/overview");
      await page.locator("#nav-toggle").click();
      await page.locator("#palette-open").click();
      await page.locator("#palette").waitFor();
    },
  ]);
  const report: string[] = [];
  const exempt: string[] = [];
  for (const [name, enter] of states) {
    await enter();
    await page.evaluate(() => {
      for (const node of document.querySelectorAll("details"))
        (node as HTMLDetailsElement).open = true;
    });
    await settleView(page);
    const result = await page.evaluate(auditPage, TOUCH_MINIMUM);
    exempt.push(...result.exempt);
    if (hasProblems(result)) report.push(`${name}\n${formatAudit(result)}`);
    else expect(result.measured, name).toBeGreaterThanOrEqual(3);
    expect(await noOverflow(page), `${name} overflows`).toBe(true);
    await page.keyboard.press("Escape");
  }
  expect(report.join("\n\n")).toBe("");
  expect(unexpectedExemptions(exempt)).toEqual([]);
  // The truncating names in the compiled build still end in an ellipsis.
  await visit("#/overview");
  const truncation = await checkTruncation(page);
  expect(truncation.problems).toEqual([]);
  expect(
    truncation.checked.some((name) => name.includes("agent-glance-name")),
  ).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
}, 120000);

it("does not rewrite the URL back to Runs when another view was already navigated to", async () => {
  const { page, errors } = await open("#/overview");
  const id = "1794100000500-00000000-0000-4000-8000-000000000001";
  let release: () => void = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const meta = {
    version: 1,
    runId: id,
    lane: "custom-builder",
    task: "WEB-1",
    harness: "codex",
    sessionId: null,
    startedAt: "2026-11-08T00:00:00Z",
    status: "finished",
    events: 0,
    bytes: 0,
    truncated: false,
    omitted: 0,
    finalState: "waiting",
  };
  await page.route("**/api/runs**", async (route) => {
    const url = new URL(route.request().url());
    await gate;
    await route.fulfill({
      json:
        url.pathname === "/api/runs"
          ? { runs: [meta], nextCursor: null, incomplete: false }
          : { meta, events: [], nextCursor: 0, incomplete: false },
    });
  });
  await page.goto(`${base}#/runs`);
  await page.locator("#view-runs:not([hidden])").waitFor();
  // The browser has committed the new fragment but hashchange has not run yet.
  await page.evaluate(() => history.pushState(null, "", "#/relationships"));
  release();
  await page.locator("#runs-status").filter({ hasText: "1 run" }).waitFor();
  expect(await hash(page)).toBe("#/relationships");
  await page.evaluate(() =>
    window.dispatchEvent(new HashChangeEvent("hashchange")),
  );
  await page.locator("#view-relationships:not([hidden])").waitFor();
  expect(await hash(page)).toBe("#/relationships");
  expect(errors).toEqual([]);
  await page.close();
}, 30000);

it("marks #refresh aria-busy only while a refresh is in flight", async () => {
  const { page, errors } = await open("#/overview");
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/snapshot", async (route) => {
    await gate;
    await route.continue();
  });
  const refresh = page.locator("#refresh");
  await refresh.click();
  await until(
    async () => (await refresh.getAttribute("aria-busy")) === "true",
    "aria-busy set while in flight",
  );
  expect(await refresh.getAttribute("aria-store.busy")).toBeNull();
  release();
  await until(
    async () => (await refresh.getAttribute("aria-busy")) === null,
    "aria-busy removed afterwards",
  );
  expect(errors).toEqual([]);
  await page.close();
}, 30000);

for (const graph of ["communication", "dependencies"]) {
  it(`restores scroll on the Relationships view after a reload (${graph} graph)`, async () => {
    const { page, errors } = await open(`#/relationships?graph=${graph}`, 700);
    await page.setViewportSize({ width: 700, height: 200 });
    await page.locator("#graph-host .relay-graph").waitFor();
    const max = await page.evaluate(
      () => document.documentElement.scrollHeight - window.innerHeight,
    );
    expect(max).toBeGreaterThan(150);
    // Scroll to a point only reachable once the graph has been drawn.
    const target = max - 10;
    await page.evaluate((y) => window.scrollTo(0, y), target);
    expect(await page.evaluate(() => window.scrollY)).toBe(target);
    await page.reload();
    await page.locator("#graph-host .relay-graph").waitFor();
    await until(
      async () => (await page.evaluate(() => window.scrollY)) === target,
      "relationships scroll restored",
    );
    expect(await page.locator("#graph-view").inputValue()).toBe(graph);
    expect(errors).toEqual([]);
    await page.close();
  }, 30000);
}

it("restores scroll and 'How to read' disclosures after a full reload, but not after a fresh navigation", async () => {
  const { page, errors } = await open("#/tasks?layout=board", 700);
  await page.setViewportSize({ width: 700, height: 260 });
  await page.locator('#tasks .card[data-task-id="WEB-1"]').waitFor();
  const tall = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight,
  );
  expect(tall).toBeGreaterThan(60);
  const info = page.locator('details[data-key="info-tasks"]');
  expect(await info.evaluate((node: HTMLDetailsElement) => node.open)).toBe(
    false,
  );
  await info.locator("summary").click();
  expect(await info.evaluate((node: HTMLDetailsElement) => node.open)).toBe(
    true,
  );
  await page.evaluate(() => window.scrollTo(0, 80));
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  const board = page.locator("#tasks");
  const overflowing = await board.evaluate(
    (node) => node.scrollWidth > node.clientWidth,
  );
  expect(overflowing).toBe(true);
  await board.evaluate((node) => {
    node.scrollLeft = 40;
  });
  const boardLeft = await board.evaluate((node) => node.scrollLeft);
  expect(boardLeft).toBeGreaterThan(0);

  await page.reload();
  await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
  await page.locator('#tasks .card[data-task-id="WEB-1"]').waitFor();
  expect(await info.evaluate((node: HTMLDetailsElement) => node.open)).toBe(
    true,
  );
  await until(
    async () => (await page.evaluate(() => window.scrollY)) === scrolled,
    "window scroll restored",
  );
  expect(await board.evaluate((node) => node.scrollLeft)).toBe(boardLeft);
  // Polls keep the restored state.
  await page.waitForTimeout(5500);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  expect(await info.evaluate((node: HTMLDetailsElement) => node.open)).toBe(
    true,
  );

  // The agents disclosure is remembered independently, and closing is remembered too.
  await info.locator("summary").click();
  await page.goto(`${base}#/agents`);
  await page.locator("#view-agents:not([hidden])").waitFor();
  const agentsInfo = page.locator('details[data-key="info-agents"]');
  await agentsInfo.locator("summary").click();
  await page.reload();
  await page.locator("#view-agents:not([hidden])").waitFor();
  expect(
    await agentsInfo.evaluate((node: HTMLDetailsElement) => node.open),
  ).toBe(true);
  expect(await info.evaluate((node: HTMLDetailsElement) => node.open)).toBe(
    false,
  );

  // A fresh navigation in the same tab starts at the top with disclosures closed.
  await page.goto("about:blank");
  await page.goto(`${base}#/tasks`);
  await page.locator('#tasks .card[data-task-id="WEB-1"]').waitFor();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await info.evaluate((node: HTMLDetailsElement) => node.open)).toBe(
    false,
  );
  expect(
    await agentsInfo.evaluate((node: HTMLDetailsElement) => node.open),
  ).toBe(false);

  // Stored values are planted BEFORE the next document loads (an init script
  // rewrites them after the old page's pagehide save), then the tab reloads.
  // The valid record must restore, so the sanitizer is demonstrably in the
  // path; the hostile one must be ignored field by field without page errors.
  await page.addInitScript(() => {
    if (!window.name.startsWith("plant:")) return;
    window.sessionStorage.setItem("crewplane-ui-state", window.name.slice(6));
  });
  const plant = (value: string) =>
    page.evaluate((text) => {
      window.name = `plant:${text}`;
    }, value);
  const stored = () =>
    page.evaluate(() => window.sessionStorage.getItem("crewplane-ui-state"));
  const reloadTasks = async () => {
    await page.reload();
    await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
    await page.locator('#tasks .card[data-task-id="WEB-1"]').waitFor();
  };
  const disclosure = () =>
    info.evaluate((node: HTMLDetailsElement) => node.open);

  await gotoRoute(page, "#/tasks?layout=board");
  await page.locator('#tasks[data-scroll-key="task-board"]').waitFor();
  await plant(
    JSON.stringify({
      v: 1,
      view: "tasks",
      scroll: { tasks: 70 },
      panes: { "task-board": [30, 0] },
      open: ["info-tasks"],
    }),
  );
  await reloadTasks();
  expect(await disclosure()).toBe(true);
  await until(
    async () => (await page.evaluate(() => window.scrollY)) === 70,
    "planted valid scroll restored",
  );
  expect(await board.evaluate((node) => node.scrollLeft)).toBe(30);

  for (const hostile of [
    "{not json",
    '"a string"',
    JSON.stringify({ v: 2, view: "tasks", scroll: { tasks: 70 } }),
    JSON.stringify({ v: 1, view: "constructor", scroll: { tasks: 70 } }),
  ]) {
    await plant(hostile);
    await reloadTasks();
    expect(await page.evaluate(() => window.scrollY), hostile).toBe(0);
    expect(await disclosure(), hostile).toBe(false);
  }

  // A record that is valid in parts: only the valid parts apply.
  await plant(
    JSON.stringify({
      v: 1,
      view: "tasks",
      scroll: { tasks: "70", "x y": 5, __proto__x: 9 },
      panes: { "task-board": ["a", {}], "bad key!": [1, 1] },
      open: ["info-tasks", "<script>", 7, "info-nope-"],
    }),
  );
  await reloadTasks();
  expect(await disclosure()).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await board.evaluate((node) => node.scrollLeft)).toBe(0);
  // The next save rewrites the hostile record from live state only.
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const rewritten = JSON.parse((await stored()) ?? "null");
  expect(rewritten.open).toEqual(["info-tasks"]);
  expect(rewritten.scroll).not.toHaveProperty("x y");
  expect(errors).toEqual([]);
  await page.close();
}, 60000);

it("switches to live updates, pushes board changes without polling, and shows the transport", async () => {
  const { page, errors } = await open();
  const wrap = page.locator("#connection-wrap");
  await page.locator('#connection-wrap[data-mode="live"]').waitFor();
  await page
    .locator("#connection-time")
    .filter({ hasText: "live updates" })
    .waitFor();
  expect(await page.locator("#connection").textContent()).toBe("Live");
  // With the stream delivering, snapshot polling stops: block it entirely and
  // a new board message must still arrive by push.
  let snapshotRequests = 0;
  await page.route("**/api/snapshot", (route) => {
    snapshotRequests += 1;
    return route.abort();
  });
  await page.goto(`${base}#/messages?filter=all`);
  const text = "Pushed over the live stream";
  agents(
    "send",
    "--agent",
    "captain",
    "--to",
    "all",
    "--kind",
    "update",
    "--text",
    text,
  );
  await page.locator("#messages").filter({ hasText: text }).waitFor();
  expect(snapshotRequests).toBe(0);
  expect(await wrap.getAttribute("data-state")).toBe("live");
  expect(await page.locator("#error").isVisible()).toBe(false);
  expect(errors).toEqual([]);
  await page.close();
}, 45000);

it("falls back to polling when the event stream is blocked, with the banner semantics unchanged", async () => {
  const { page, errors } = await open("", 1440, async (target) => {
    // Short reconnect delays, so the page notices the unblocked stream at once
    // instead of after a production backoff (up to a minute).
    await target.addInitScript(() => {
      (
        window as unknown as { crewplaneLiveTuning: unknown }
      ).crewplaneLiveTuning = { backoffBaseMs: 50, backoffCapMs: 200 };
    });
    await target.route("**/api/events", (route) => route.abort());
  });
  await page.locator('#connection-wrap[data-mode="polling"]').waitFor();
  await page
    .locator("#connection-time")
    .filter({ hasText: "polling" })
    .waitFor();
  expect(await page.locator("#connection").textContent()).toBe("Live");
  // Polling is the old behaviour: a failed poll shows the retained-snapshot banner.
  await page.route("**/api/snapshot", (route) => route.abort());
  await page.locator("#refresh").click();
  await page
    .locator("#connection")
    .filter({ hasText: "Disconnected" })
    .waitFor();
  const banner = page.locator("#error");
  await banner.filter({ hasText: "Showing the last snapshot" }).waitFor();
  expect(await banner.textContent()).toContain("Retrying every 5s.");
  expect(await page.locator("#view-overview").isVisible()).toBe(true);
  await page.unroute("**/api/snapshot");
  await page.locator("#refresh").click();
  await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
  expect(await banner.isVisible()).toBe(false);
  // Unblocking the stream is picked up by the reconnect loop.
  await page.unroute("**/api/events");
  await page.locator('#connection-wrap[data-mode="live"]').waitFor({
    timeout: 10000,
  });
  expect(withoutInjectedFailures(errors)).toEqual([]); // the aborts are this test's own
  await page.close();
}, 60000);

it("falls back to polling when the stream endpoint answers with something else", async () => {
  const { page, errors } = await open("", 1440, async (target) => {
    await target.route("**/api/events", (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html>proxy page</html>",
      }),
    );
  });
  await page.locator('#connection-wrap[data-mode="polling"]').waitFor();
  expect(await page.locator("#connection").textContent()).toBe("Live");
  expect(errors).toEqual([]);
  await page.close();
}, 45000);
