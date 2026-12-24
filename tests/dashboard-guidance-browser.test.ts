import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { controlDirectory, ensureControlDirectory } from "../src/control.ts";
import { main as coordination } from "../src/engine/agents.ts";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { createTraceStore } from "../src/engine/operational-traces.ts";

// What a person needs to act: holds, checkpoints and a stopped supervisor are
// named, commands are complete, and nothing opens or moves out of sight.
const stateBase = mkdtempSync(join(tmpdir(), "crewplane-guidance-ui-state-"));
const session = newSessionToken();
const controls = { token: "55555555-5555-4555-8555-555555555555" };
// Unbroken names, the worst case for a table: nothing in them may wrap.
const longTask = `PLATFORM_${"checkout_address_validation_".repeat(3)}`;
const longLane = "implementer_for_the_checkout_and_address_service_team";
const pauseId = "00000000-0000-4000-8000-0000000000d7";
const question = Array.from(
  { length: 40 },
  (_, line) => `Request line ${line + 1}`,
).join("\n");
let browser: Browser;
let controlled: ReturnType<typeof createDashboard>;
let readOnly: ReturnType<typeof createDashboard>;
let root = "";
let dir = "";

const board = (...args: string[]) =>
  coordination(args, root) as unknown as Promise<{ id: string }>;
const base = (server: typeof controlled) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
const record = (lane: string, extra: object) => ({
  key: lane,
  lane,
  task: null,
  cwd: root,
  harness: "codex",
  status: "idle",
  reason: "",
  seen: [],
  runs: [],
  noProgress: 0,
  inputTokens: 0,
  outputTokens: 0,
  startedAt: new Date().toISOString(),
  ...extra,
});
const saveState = (extra: object = {}) => {
  // Replaced whole, as the supervisor does: a half-written file reads as lost.
  const file = join(dir, "state.json");
  writeFileSync(
    `${file}.tmp`,
    JSON.stringify({
      version: 2,
      running: true,
      checkedAt: new Date().toISOString(),
      pid: process.pid,
      generation: "gen-guidance",
      draining: false,
      held: ["runner"],
      commands: [],
      notices: {},
      laneRev: { builder: 1, runner: 1 },
      controlSeq: 0,
      controlLog: [],
      records: {
        runner: record("runner", { status: "running", pid: process.pid }),
        [`${longLane}:${longTask}`]: record(longLane, {
          key: `${longLane}:${longTask}`,
          task: longTask,
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:12:00.000Z",
          costKnown: true,
          reportedCostUsd: 1.25,
        }),
        "builder:T1": record("builder", {
          key: "builder:T1",
          task: "T1",
          status: "paused",
          pauseKind: "decision",
          pauseId,
          reason: question,
          summary: question,
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:12:00.000Z",
          costKnown: true,
          reportedCostUsd: 1.25,
        }),
      },
      ...extra,
    }),
    { mode: 0o600 },
  );
  renameSync(`${file}.tmp`, file);
};

beforeAll(async () => {
  vi.stubEnv("CREWPLANE_STATE_DIR", stateBase);
  vi.stubEnv("CREWPLANE_CACHE_DIR", join(stateBase, "cache"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-guidance-ui-")));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(root, "tasks"));
  writeFileSync(join(root, "tasks", "T1.md"), "# T1: work\nOwner: builder\n");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  await coordination(["init"], root);
  await board(
    ...["assign", "--agent", "coordinator", "--task", "T1"],
    ...["--owner", "builder", "--ref", "HEAD", "--text", "Synthetic"],
  );
  for (let index = 0; index < 30; index++)
    await board(
      ...["send", "--agent", "builder", "--to", "coordinator"],
      ...["--kind", "question", "--task", "T1", "--text", `Question ${index}`],
    );
  const status = join(root, ".crewplane-state", "tasks", "T1", "status.json");
  const assignment = JSON.parse(
    readFileSync(
      join(root, ".crewplane-state", "tasks", "T1", "assignment.json"),
      "utf8",
    ),
  );
  writeFileSync(
    status,
    JSON.stringify({
      version: 1,
      task: "T1",
      agent: "builder",
      state: "blocked",
      checkpointed: true,
      text: "Handed over at a safe point",
      assignmentId: assignment.id,
      at: new Date().toISOString(),
    }),
  );
  const traces = await createTraceStore(
    join(root, ".crewplane-state/operational-traces"),
  );
  for (let index = 1; index <= 12; index++) {
    const id = String(index).padStart(2, "0");
    const writer = await traces.begin({
      runId: `17941000000${id}-00000000-0000-4000-8000-0000000000${id}`,
      lane: "builder",
      task: "T1",
      harness: "codex",
    });
    await writer.emit({ kind: "started" });
    await writer.finish("finished", null);
  }
  dir = controlDirectory(root);
  await ensureControlDirectory(dir);
  mkdirSync(join(dir, "commands"), { recursive: true, mode: 0o700 });
  const lane = { enabled: true, harness: "codex" };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      root,
      binary: "/bin/sh",
      allowedTasks: ["T1"],
      maxParallel: 2,
      intervalSeconds: 60,
      maxRunMinutes: 10,
      maxRunsPerHour: 10,
      confirmedStoppedAt: "2026-01-01T00:00:00.000Z",
      lanes: {
        coordinator: lane,
        builder: lane,
        runner: lane,
        [longLane]: lane,
      },
    }),
  );
  saveState();
  const live = { intervalMs: 200, maxIntervalMs: 1000 };
  controlled = createDashboard(root, {
    session: { token: session },
    controls,
    live,
  });
  readOnly = createDashboard(root, { session: { token: session }, live });
  for (const server of [controlled, readOnly])
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  browser = await chromium.launch();
}, 60000);
afterAll(async () => {
  await browser?.close();
  for (const server of [controlled, readOnly]) {
    server?.closeAllConnections();
    await new Promise<void>((done) => server?.close(() => done()));
  }
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(stateBase, { recursive: true, force: true });
});

const go = (page: Page, hash: string) =>
  page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS)
    await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
};
async function open(
  server: typeof controlled,
  hash: string,
  viewport = { width: 1280, height: 900 },
  touch = false,
) {
  const context = await browser.newContext({
    viewport,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const token = server === controlled ? `&controls=${controls.token}` : "";
  await page.goto(`${base(server)}#token=${session}${token}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await go(page, hash);
  return page;
}

it("names a hold on a running agent and a checkpoint for what they are", async () => {
  const page = await open(readOnly, "#/overview");
  const attention = page.locator("#attention");
  await attention.getByText("runner is on hold and still running").waitFor();
  await attention.getByText("Checkpoint", { exact: true }).waitFor();
  expect(await attention.textContent()).not.toContain("explicitly");
  await shot(page, "g-overview");
  await go(page, "#/agents?agent=runner");
  const detail = page.locator("#agent-detail");
  await detail.getByText("Running · on hold", { exact: true }).waitFor();
  await detail.getByText(/^On hold: it finishes the current run/).waitFor();
  await go(page, "#/tasks?task=T1");
  await page
    .locator("#task-detail")
    .getByText("Checkpoint", { exact: true })
    .first()
    .waitFor();
  await page.context().close();
}, 60000);

it("gives complete commands to answer a question and a decision", async () => {
  const page = await open(readOnly, "#/messages?filter=open");
  await page
    .locator("#questions")
    .getByText(
      `crewplane resolve --lane builder --task T1 --pause ${pauseId} --approve true --text 'Your note'`,
    )
    .waitFor();
  const row = page.locator("[data-message-id]").first();
  const id = await row.getAttribute("data-message-id");
  await row.click();
  const command = page.locator(".answer-command .command-text");
  await command.waitFor();
  expect(await command.textContent()).toBe(
    `crewplane agents send --agent coordinator --to builder --kind answer --reply-to ${id} --text 'Your answer'`,
  );
  await shot(page, "g-answer");
  await page.context().close();
}, 60000);

it("keeps the message being read in place when new ones arrive", async () => {
  const page = await open(readOnly, "#/messages?filter=all");
  const row = page.locator("[data-message-id]").nth(14);
  await row.waitFor();
  const id = await row.getAttribute("data-message-id");
  // Looked up anew in each step: the page redraws once more when its
  // configuration arrives, and a row it replaced has no position.
  const top = (scrollTo?: number) =>
    page.evaluate(
      ([wanted, target]) => {
        const at = () =>
          document
            .querySelector(`[data-message-id="${wanted}"]`)
            ?.getBoundingClientRect().top ?? Number.NaN;
        if (typeof target === "number") window.scrollBy(0, at() - target);
        return Math.round(at());
      },
      [id, scrollTo] as const,
    );
  const before = await top(200);
  expect(Math.abs(before - 200)).toBeLessThanOrEqual(1);
  await board(
    ...["send", "--agent", "builder", "--to", "coordinator"],
    ...["--kind", "update", "--task", "T1", "--text", "A new arrival"],
  );
  await page.getByText("A new arrival").first().waitFor({ state: "attached" });
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  await page.context().close();
}, 60000);

it("warns before a command that a stopped supervisor would refuse, and keeps the note", async () => {
  const page = await open(controlled, "#/agents?agent=builder");
  const nudge = page.getByRole("button", { name: "Nudge", exact: true });
  await nudge.click();
  expect(await page.locator("#control-warning").count()).toBe(0);
  await page.getByRole("button", { name: "Keep as is" }).click();
  try {
    saveState({ running: false });
    await go(page, "#/system");
    await page.getByText("crewplane start", { exact: true }).waitFor();
    await go(page, "#/agents?agent=builder");
    await nudge.click();
    await page.locator("#control-warning").waitFor();
    expect(await page.locator("#control-warning").textContent()).toContain(
      "Run crewplane start first",
    );
    await shot(page, "g-warning");
    await page.locator("#control-note").fill("Keep this note");
    await page
      .locator("#control-dialog")
      .getByRole("button", { name: "Nudge" })
      .click();
    await page.locator("#control-dialog").waitFor({ state: "hidden" });
    // The next supervisor refuses it: another generation.
    const [name] = execFileSync("ls", [join(dir, "commands")], {
      encoding: "utf8",
    }).split("\n");
    saveState({
      controlSeq: 1,
      controlLog: [
        {
          id: name?.replace(/\.json$/, ""),
          seq: 1,
          action: "nudge",
          scope: "lane",
          target: "builder",
          outcome: "stale",
          code: "STALE_GENERATION",
          at: new Date().toISOString(),
          issuer: "dashboard",
        },
      ],
    });
    await page
      .locator("#control-feedback")
      .getByText(/started or restarted after/)
      .waitFor();
    await nudge.click();
    expect(await page.locator("#control-note").inputValue()).toBe(
      "Keep this note",
    );
  } finally {
    saveState();
    await page.context().close();
  }
}, 60000);

it("shows that notes wait for an agent, but not what they say", async () => {
  const page = await open(readOnly, "#/agents?agent=builder");
  try {
    saveState({
      notices: { builder: ["a private note", "another"] },
      noticeQueuedAt: { builder: "2026-01-01T00:00:00.000Z" },
    });
    await page
      .locator("#agent-detail")
      .getByText(/^2 notes wait for its next run\. The oldest was queued/)
      .waitFor();
    expect(await page.content()).not.toContain("a private note");
    await shot(page, "g-notes");
    // The table stays beside the pane, never under it.
    const edges = await page.evaluate(() => {
      const table = document.querySelector(".agents-table") as Element;
      const pane = document.querySelector("#agent-detail") as Element;
      return [
        table.getBoundingClientRect().right,
        pane.getBoundingClientRect().left,
      ];
    });
    expect(edges[0]).toBeLessThanOrEqual(edges[1] ?? 0);
  } finally {
    saveState();
    await page.context().close();
  }
}, 60000);

it("offers no retry that cannot work without a session", async () => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(base(readOnly));
  await page
    .locator("#error")
    .getByText(/Reopen the URL/)
    .waitFor();
  for (const id of ["error", "loading", "connection-time"])
    expect(await page.locator(`#${id}`).textContent()).not.toContain(
      "Retrying",
    );
  await page.context().close();
}, 60000);

it("says that a configured supervisor was never started", async () => {
  // No work waits either: with some, the Overview says that instead.
  const file = join(dir, "state.json");
  const task = join(root, ".crewplane-state", "tasks", "T1");
  const kept = join(root, ".crewplane-state", "kept");
  renameSync(file, `${file}.kept`);
  renameSync(task, kept);
  const page = await open(readOnly, "#/overview");
  try {
    await page
      .locator("#attention")
      .getByText("The supervisor has not been started yet")
      .waitFor();
    await shot(page, "g-not-started");
  } finally {
    renameSync(kept, task);
    renameSync(`${file}.kept`, file);
    await page.context().close();
  }
}, 60000);

it("says how to start again when the supervisor stopped reporting, and announces a state once", async () => {
  const page = await open(readOnly, "#/system");
  const status = page.locator("#headless-status");
  await status.getByText("running").waitFor();
  await page.evaluate(() => {
    const seen = window as unknown as { rewrites: number };
    seen.rewrites = 0;
    for (const id of ["headless", "monitor", "watchdog"])
      new MutationObserver(() => {
        seen.rewrites++;
      }).observe(document.getElementById(`${id}-status`) as Node, {
        childList: true,
        subtree: true,
        characterData: true,
      });
  });
  const rewrites = () =>
    page.evaluate(() => (window as unknown as { rewrites: number }).rewrites);
  try {
    // A new snapshot that changes no state renders the page again.
    const before = await page.locator("#headless-note").textContent();
    saveState({ held: ["runner", "coordinator"] });
    await expect
      .poll(() => page.locator("#headless-note").textContent(), {
        timeout: 20000,
      })
      .not.toBe(before);
    expect(await rewrites()).toBe(0);
    saveState({ checkedAt: "2026-01-01T00:00:00.000Z" });
    await page.getByText("crewplane start", { exact: true }).waitFor();
    await page.getByText(/^The supervisor has stopped reporting/).waitFor();
    expect(await status.textContent()).toContain("stale");
  } finally {
    saveState();
    await page.context().close();
  }
}, 60000);

it("shows a whole request and opens a run in view on a phone", async () => {
  const phone = { width: 390, height: 844 };
  const page = await open(readOnly, "#/overview", phone, true);
  const text = page.locator("#attention .agent-request-text").first();
  await text.waitFor();
  expect(
    await text.evaluate((node) => node.scrollHeight - node.clientHeight),
  ).toBeLessThanOrEqual(1);
  await go(page, "#/runs");
  const row = page.locator(".run-row").nth(2);
  await row.waitFor();
  await page.locator("#run-summary > *").first().waitFor();
  // Choosing the newest run by itself must not move the page.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  for (let tap = 0; tap < 2; tap++) {
    await row.tap();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.id), {
        timeout: 20000,
      })
      .toBe("timeline-heading");
    const top = await page
      .locator("#timeline-heading")
      .evaluate((node) => node.getBoundingClientRect().top);
    expect(top).toBeGreaterThanOrEqual(0);
    // As far up as the length of the page allows.
    expect(top).toBeLessThan(phone.height / 2);
    if (!tap) await shot(page, "g-run-phone");
    // The second tap is on the run that is already open.
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      (document.activeElement as HTMLElement).blur();
    });
  }
  await page.context().close();
}, 60000);

it("fits the usage page at tablet widths", async () => {
  for (const width of [740, 760, 820, 880, 912]) {
    const page = await open(readOnly, "#/usage", { width, height: 1000 }, true);
    await page.locator(".usage-table").first().waitFor();
    const wide = await page.evaluate(() => {
      const limit = document.documentElement.clientWidth;
      const over = [...document.querySelectorAll("#usage-body *")]
        .filter((n) => n.getBoundingClientRect().right > limit + 1)
        .map((n) => `${n.tagName}.${n.className}`);
      const cards = [...document.querySelectorAll("#usage-body .panel")]
        .filter((n) => n.scrollWidth > n.clientWidth + 1)
        .map((n) => `card ${n.scrollWidth}>${n.clientWidth}`);
      return [...over, ...cards];
    });
    expect.soft(wide, `at ${width}px`).toEqual([]);
    if (width === 820) await shot(page, "g-usage-820");
    await page.context().close();
  }
}, 60000);
