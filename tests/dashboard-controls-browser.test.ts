import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { controlDirectory, ensureControlDirectory } from "../src/control.ts";
import { main as coordination } from "../src/engine/agents.ts";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { createTraceStore } from "../src/engine/operational-traces.ts";
import { failOnConsoleErrors } from "./support/console-errors.ts";
import { gotoRoute } from "./support/route.ts";

// UI tests only: operator controls in a real browser against the real HTTP
// server. A fake supervisor stands in for the process that consumes commands
// and records the outcome the test chooses in state.controlLog, exactly where
// the real one does. These tests prove what the page renders, sends and
// reconciles; they say nothing about what a supervisor applies. The real
// supervisor is exercised by src/engine/dashboard-controls-verbs.test.ts and
// src/engine/supervisor-revision.test.ts, and the real CLI by
// tests/dashboard-controls-cli-parity.test.ts.
declare global {
  interface Window {
    crewplane: {
      route: { view: string; params: Record<string, string> };
    };
  }
}
const previousState = process.env.CREWPLANE_STATE_DIR;
const stateBase = mkdtempSync(join(tmpdir(), "crewplane-controls-ui-state-"));
process.env.CREWPLANE_STATE_DIR = stateBase;
// Updater caches and supervisor registrations stay out of the real home too.
const previousCache = process.env.CREWPLANE_CACHE_DIR;
process.env.CREWPLANE_CACHE_DIR = join(stateBase, "cache");
const run = "1794100000001-00000000-0000-4000-8000-000000000001";
const decision = "00000000-0000-4000-8000-0000000000d1";
const session = newSessionToken();
const controls = { token: "33333333-3333-4333-8333-333333333333" };
let browser: Browser;
let root = "";
let dir = "";
let withControls: ReturnType<typeof createDashboard>;
let readOnly: ReturnType<typeof createDashboard>;
let on = "";
let off = "";
let ticker: ReturnType<typeof setInterval> | undefined;
let nextOutcome = { outcome: "applied", code: "RELEASED" };
const seen: Array<{ action: string; body: Record<string, unknown> }> = [];

const record = (lane: string, task: string, extra: object) => ({
  key: `${lane}:${task}`,
  lane,
  task,
  cwd: root,
  harness: "codex",
  status: "paused",
  reason: "x",
  seen: [],
  runs: [],
  noProgress: 0,
  inputTokens: 0,
  outputTokens: 0,
  ...extra,
});
const state = () => ({
  version: 2,
  running: true,
  checkedAt: new Date().toISOString(),
  pid: process.pid,
  generation: "gen-ui",
  draining: false,
  held: ["reviewer"],
  commands: [] as string[],
  notices: {},
  laneRev: { builder: 4, reviewer: 2, worker: 1, runner: 7 },
  controlSeq: 0,
  controlLog: [] as unknown[],
  records: {
    "builder:CP-101": record("builder", "CP-101", {
      pauseKind: "decision",
      pauseId: decision,
      sessionId: "sess_builder",
    }),
    "worker:CP-201": record("worker", "CP-201", {
      pauseKind: "failure",
      sessionId: "sess_worker",
      runId: "1794100000009-00000000-0000-4000-8000-000000000009",
    }),
    "runner:CP-301": record("runner", "CP-301", {
      status: "running",
      pid: process.pid,
      runId: run,
    }),
  },
});
const stateFile = () => join(dir, "state.json");
const load = () =>
  JSON.parse(readFileSync(stateFile(), "utf8")) as ReturnType<typeof state>;
const save = (value: unknown) =>
  writeFileSync(stateFile(), JSON.stringify(value), { mode: 0o600 });

/** Records one outcome per queued command, like the supervisor does. */
let heartbeat = true;
function fakeSupervisor() {
  if (heartbeat) {
    // A live supervisor refreshes checkedAt every interval. The server treats
    // a state older than 2 * intervalSeconds + 5 s as stale and then offers no
    // Stop; a fixture stamped once in beforeAll goes stale 25 s into the file,
    // which a loaded machine reaches before the later tests run.
    const current = load();
    if (Date.now() - Date.parse(current.checkedAt) > 1000) {
      current.checkedAt = new Date().toISOString();
      save(current);
    }
  }
  const commands = join(dir, "commands");
  for (const name of readdirSync(commands)) {
    if (!name.endsWith(".json")) continue;
    const value = JSON.parse(readFileSync(join(commands, name), "utf8"));
    seen.push({ action: value.action, body: value });
    const current = load();
    current.controlSeq += 1;
    current.controlLog.push({
      id: name.replace(/\.json$/, ""),
      seq: current.controlSeq,
      action: value.action,
      scope: value.run ? "run" : value.lane ? "lane" : "instance",
      target: value.run ?? value.lane ?? null,
      outcome: nextOutcome.outcome,
      code: nextOutcome.code,
      at: new Date().toISOString(),
      issuer: "dashboard",
    });
    current.commands.push(name);
    save(current);
    unlinkSync(join(commands, name));
  }
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-controls-ui-")));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  await coordination(["init"], root);
  const traces = await createTraceStore(
    join(root, ".crewplane-state/operational-traces"),
  );
  const writer = await traces.begin({
    runId: run,
    lane: "runner",
    task: "CP-301",
    harness: "codex",
  });
  await writer.emit({ kind: "started" });
  dir = controlDirectory(root);
  await ensureControlDirectory(dir);
  mkdirSync(join(dir, "commands"), { recursive: true, mode: 0o700 });
  const lane = { enabled: true, harness: "codex" };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      root,
      binary: process.execPath,
      allowedTasks: [],
      maxParallel: 2,
      intervalSeconds: 10,
      maxRunMinutes: 10,
      maxRunsPerHour: 10,
      lanes: { builder: lane, reviewer: lane, worker: lane, runner: lane },
    }),
  );
  save(state());
  withControls = createDashboard(root, {
    session: { token: session },
    controls,
    live: { intervalMs: 200, maxIntervalMs: 1000 },
  });
  readOnly = createDashboard(root, { session: { token: session } });
  for (const server of [withControls, readOnly])
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  on = `http://127.0.0.1:${(withControls.address() as AddressInfo).port}/`;
  off = `http://127.0.0.1:${(readOnly.address() as AddressInfo).port}/`;
  ticker = setInterval(fakeSupervisor, 80);
  browser = await chromium.launch();
}, 60000);

afterAll(async () => {
  if (ticker) clearInterval(ticker);
  await browser?.close();
  for (const server of [withControls, readOnly])
    await new Promise<void>((done) => server?.close(() => done()));
  rmSync(root, { recursive: true, force: true });
  rmSync(stateBase, { recursive: true, force: true });
  if (previousState === undefined) delete process.env.CREWPLANE_STATE_DIR;
  else process.env.CREWPLANE_STATE_DIR = previousState;
  if (previousCache === undefined) delete process.env.CREWPLANE_CACHE_DIR;
  else process.env.CREWPLANE_CACHE_DIR = previousCache;
});

async function open(base: string, fragment: string, view?: string) {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 900 },
  });
  const errors: string[] = [];
  const posts: string[] = [];
  failOnConsoleErrors(page, errors);
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(request.url());
  });
  await page.goto(`${base}#${fragment}`);
  await page.locator("#loading").waitFor({ state: "hidden", timeout: 15000 });
  if (view) await go(page, view);
  return { page, errors, posts };
}
const go = gotoRoute;
const agentHash = (lane: string) => `/agents?agent=${lane}`;
/** The accessible name; the button itself reads "Approve". */
const approve = "Approve (CP-101) for builder";
const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

it("adds no controls UI, token handling or requests without server support", async () => {
  const { page, errors, posts } = await open(
    off,
    `token=${session}`,
    agentHash("builder"),
  );
  await page.locator("#agent-detail h2").waitFor();
  expect(
    await page.locator(".control-button, dialog, #control-feedback").count(),
  ).toBe(0);
  expect(await page.locator(".sidebar-foot").textContent()).toBe(
    "Read-only · local only",
  );
  expect(posts).toEqual([]);
  expect(errors).toEqual([]);
  await page.close();
});

it("stays read-only when the page was opened without the controls token", async () => {
  const { page, posts } = await open(
    on,
    `token=${session}`,
    agentHash("builder"),
  );
  await page.locator("#agent-detail h2").waitFor();
  await page
    .locator(".sidebar-foot")
    .getByText(/open the controls URL/)
    .waitFor();
  expect(await page.locator(".control-button").count()).toBe(0);
  expect(posts).toEqual([]);
  await page.close();
});

it("keeps the controls token out of the address bar, history and DOM", async () => {
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
  );
  expect(page.url()).not.toContain(controls.token);
  expect(page.url()).not.toContain(session);
  expect(await page.content()).not.toContain(controls.token);
  await page.close();
});

it("asks again when the controls URL is opened while an answer is on its way", async () => {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 900 },
  });
  let answer = () => {};
  let asked = 0;
  await page.route("**/api/controls", async (route) => {
    asked += 1;
    if (asked > 1) return route.fallback();
    await new Promise<void>((done) => {
      answer = done;
    });
    await route.fulfill({ json: { version: 1, enabled: false } });
  });
  await page.goto(`${on}#token=${session}`);
  await page.locator("#loading").waitFor({ state: "hidden", timeout: 15000 });
  await expect.poll(() => asked).toBe(1);
  await page.evaluate((token) => {
    window.location.hash = `#controls=${token}`;
  }, controls.token);
  await page.waitForFunction(() => !window.location.hash.includes("controls"));
  answer();
  await page
    .locator(".sidebar-foot")
    .getByText("Operator controls on")
    .waitFor();
  await page.close();
});

it("offers only the verbs that apply to each agent", async () => {
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("builder"),
  );
  await button(page, "Pause").waitFor();
  expect(await button(page, "Resume").count()).toBe(0);
  expect(await button(page, approve).count()).toBe(0);
  await page.getByRole("button", { name: "Approve", exact: true }).waitFor();
  await page.getByRole("button", { name: "Deny", exact: true }).waitFor();
  await go(page, agentHash("reviewer"));
  await button(page, "Resume").waitFor();
  expect(await button(page, "Pause").count()).toBe(0);
  await go(page, agentHash("worker"));
  await button(page, "Retry").first().waitFor();
  await button(page, "Retry with new session").waitFor();
  await go(page, agentHash("runner"));
  await button(page, "Cancel run").waitFor();
  expect(await button(page, "Approve").count()).toBe(0);
  await page.close();
});

it("says on Overview, Agents and System that an instance hold is lifted from the CLI, with a copyable command", async () => {
  const before = load();
  save({ ...before, instanceHeld: true });
  try {
    // Read-only and controls-enabled pages both say it: lifting is CLI-only.
    for (const [base, fragment] of [
      [off, `token=${session}`],
      [on, `token=${session}&controls=${controls.token}`],
    ] as const) {
      const { page, errors, posts } = await open(base, fragment);
      for (const view of ["/", "/agents", "/system"]) {
        await go(page, view);
        const hint = page.locator(
          `#view-${view === "/" ? "overview" : view.slice(1)} .instance-hold`,
        );
        await hint.waitFor({ timeout: 15000 });
        expect(await hint.locator("code").textContent()).toBe(
          "crewplane resume --all true",
        );
        expect(await hint.textContent()).toContain("cannot lift it");
        await hint.getByRole("button", { name: "Copy command" }).click();
        await hint
          .locator("[role=status]")
          .getByText(/Copied|copy it/)
          .waitFor();
      }
      expect(posts).toEqual([]);
      expect(errors).toEqual([]);
      await page.close();
    }
    // Without a hold there is no hint.
    save({ ...before, instanceHeld: false });
    const { page } = await open(off, `token=${session}`, "/agents");
    await page
      .locator("#agent-count")
      .getByText(/agents/)
      .waitFor();
    expect(await page.locator(".instance-hold").count()).toBe(0);
    await page.close();
  } finally {
    save(before);
  }
});

it("keeps the copy result visible when the page re-renders before the copy settles", async () => {
  const before = load();
  save({ ...before, instanceHeld: true });
  try {
    const { page } = await open(off, `token=${session}`, "/system");
    // A slow clipboard: the result arrives after several live re-renders (the
    // live interval is 200 ms), which replace the node the click handler saw.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => new Promise((done) => setTimeout(done, 900)),
        },
      });
    });
    const hint = page.locator("#view-system .instance-hold");
    await hint.getByRole("button", { name: "Copy command" }).click();
    await hint.locator("[role=status]").getByText("Copied").waitFor({
      timeout: 5000,
    });
    await page.close();
  } finally {
    save(before);
  }
});

it("offers no Stop while the supervisor heartbeat is stale", async () => {
  heartbeat = false;
  const before = load();
  save({
    ...before,
    checkedAt: new Date(Date.now() - 120_000).toISOString(),
  });
  try {
    const { page } = await open(
      on,
      `token=${session}&controls=${controls.token}`,
      "/system",
    );
    await page
      .locator(".sidebar-foot")
      .getByText("Operator controls on")
      .waitFor();
    expect(
      await page.getByRole("button", { name: "Stop supervisor" }).count(),
    ).toBe(0);
    await page.close();
  } finally {
    heartbeat = true;
    save({ ...load(), checkedAt: new Date().toISOString() });
  }
});

it("shows decisions on Overview and Messages", async () => {
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
  );
  await page.locator("#attention .decision-block").waitFor();
  await page
    .locator("#attention")
    .getByRole("button", { name: /Approve/ })
    .waitFor();
  await go(page, "/messages");
  await page.locator("#questions .decision-block").waitFor();
  await page.close();
});

it("confirms in an accessible dialog, requires the note and returns focus", async () => {
  const { page, posts } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("builder"),
  );
  const approve = page.getByRole("button", { name: "Approve", exact: true });
  await approve.focus();
  await approve.press("Enter");
  const dialog = page.locator("dialog.control-dialog");
  await dialog.waitFor({ state: "visible" });
  expect(await dialog.getAttribute("aria-labelledby")).toBe("control-title");
  expect(await page.locator("#control-title").textContent()).toBe("Approve");
  expect(await page.locator("#control-effect").textContent()).toContain(
    "revision 4",
  );
  expect(await page.evaluate(() => document.activeElement?.id)).toBe(
    "control-note",
  );
  // 44px touch targets
  for (const control of await dialog.locator("button, textarea").all()) {
    const box = await control.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  // Focus never leaves the dialog while tabbing in either direction.
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    expect(
      await page.evaluate(() => !!document.activeElement?.closest("dialog")),
    ).toBe(true);
  }
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Shift+Tab");
    expect(
      await page.evaluate(() => !!document.activeElement?.closest("dialog")),
    ).toBe(true);
  }
  // Note is required: refused locally, nothing sent.
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await page
    .locator("#control-error")
    .getByText("A note is required")
    .waitFor();
  expect(posts).toEqual([]);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  // The dialog's close event, which returns focus, is dispatched in a task of
  // its own after the dialog is already hidden; wait for it, then assert.
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Approve",
  );
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(
    "Approve",
  );
  await page.close();
});

it("queues, then shows the recorded outcome with its reason", async () => {
  nextOutcome = { outcome: "applied", code: "APPROVED" };
  seen.length = 0;
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("builder"),
  );
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.locator("#control-note").fill("looks right <b>to me</b>");
  // Hold the supervisor back so the Queued state is observable.
  const hold = ticker;
  clearInterval(hold);
  ticker = undefined;
  await page
    .locator("dialog")
    .getByRole("button", { name: "Approve", exact: true })
    .click();
  const feedback = page.locator("#control-feedback");
  await feedback.getByText(/^Queued: Approve/).waitFor();
  expect(await feedback.textContent()).toContain("Waiting for the supervisor");
  ticker = setInterval(fakeSupervisor, 80);
  await feedback
    .getByText(/Applied: The decision was approved/)
    .waitFor({ timeout: 15000 });
  expect(await feedback.textContent()).toContain("(APPROVED)");
  const sent = seen.at(-1)?.body as Record<string, unknown>;
  expect(sent).toMatchObject({
    action: "resolve",
    lane: "builder",
    task: "CP-101",
    resolution: "approve",
    pauseId: decision,
    expectRev: 4,
    issuer: "dashboard",
    text: "looks right <b>to me</b>",
  });
  expect(await feedback.locator("b").count()).toBe(0);
  await page.close();
});

it("explains stale and refused outcomes in plain language", async () => {
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("worker"),
  );
  nextOutcome = { outcome: "stale", code: "STALE_REVISION" };
  await button(page, "Retry with new session").click();
  await page.locator("#control-note").fill("stuck");
  await page
    .locator("dialog")
    .getByRole("button", { name: "Retry with new session" })
    .click();
  await page
    .locator("#control-feedback")
    .getByText(/The agent changed after you opened this/)
    .waitFor({ timeout: 15000 });
  nextOutcome = { outcome: "refused", code: "RUN_NOT_ACTIVE" };
  await go(page, agentHash("runner"));
  await button(page, "Cancel run").click();
  const dialog = page.locator("dialog");
  // Destructive: typed confirmation, not just a click.
  await dialog.getByRole("button", { name: "Cancel run" }).click();
  await page
    .locator("#control-error")
    .getByText("Type runner to confirm")
    .waitFor();
  // A phone keyboard must neither capitalise nor correct the word, and one
  // that did is still understood.
  const typed = page.locator("#control-typed");
  expect(await typed.getAttribute("autocapitalize")).toBe("none");
  expect(await typed.getAttribute("autocorrect")).toBe("off");
  await typed.fill(" Runner ");
  await dialog.getByRole("button", { name: "Cancel run" }).click();
  await page
    .locator("#control-feedback")
    .getByText(/no longer active, so there was nothing to cancel/)
    .waitFor({ timeout: 15000 });
  await page.close();
});

it("requires the explicit acknowledgement for confirm-cleanup and a long note is bounded", async () => {
  const value = load();
  value.records["worker:CP-201"] = record("worker", "CP-201", {
    cleanupUnverified: true,
    runId: "1794100000009-00000000-0000-4000-8000-000000000009",
    sessionId: "sess_worker",
  });
  save(value);
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("worker"),
  );
  await button(page, "Confirm cleanup and retry").click();
  await page.locator("#control-note").fill("inspected");
  await page
    .locator("dialog")
    .getByRole("button", { name: "Confirm cleanup and retry" })
    .click();
  await page
    .locator("#control-error")
    .getByText(/Confirm the statement/)
    .waitFor();
  expect(await page.locator("#control-ack").getAttribute("aria-invalid")).toBe(
    "true",
  );
  // A note over the limit is kept whole, counted and refused, never cut.
  const note = page.locator("#control-note");
  const count = page.locator("#control-note-count");
  const sentBefore = seen.length;
  await page.locator("#control-ack").check();
  await note.evaluate((node) => {
    (node as HTMLTextAreaElement).focus();
    document.execCommand("insertText", false, "x".repeat(2100));
  });
  expect(await note.inputValue()).toHaveLength("inspected".length + 2100);
  expect(await count.textContent()).toBe(
    "2109 of 2000 characters: 109 too many",
  );
  await page
    .locator("dialog")
    .getByRole("button", { name: "Confirm cleanup and retry" })
    .click();
  await page
    .locator("#control-error")
    .getByText(/too long: 2109 of 2000 characters/)
    .waitFor();
  expect(await note.getAttribute("aria-invalid")).toBe("true");
  expect(seen).toHaveLength(sentBefore);
  await note.fill("y".repeat(2000));
  expect(await count.textContent()).toBe("2000 of 2000 characters");
  expect(await note.getAttribute("aria-invalid")).toBeNull();
  await page.close();
});

it("offers Cancel run in the Runs view and Stop in System with strong confirmation", async () => {
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    `/runs?run=${run}`,
  );
  await page
    .locator("#run-actions")
    .getByRole("button", { name: "Cancel run" })
    .waitFor({ timeout: 15000 });
  await go(page, "/system");
  const stop = page.getByRole("button", { name: "Stop supervisor" });
  await stop.waitFor();
  await stop.click();
  expect(await page.locator("#control-effect").textContent()).toContain(
    "stays stopped",
  );
  await page
    .locator("dialog")
    .getByRole("button", { name: "Stop supervisor" })
    .click();
  await page
    .locator("#control-error")
    .getByText("Type stop to confirm")
    .waitFor();
  await page.keyboard.press("Escape");
  await page.close();
});

it("renders hostile persisted text as text", async () => {
  const value = load();
  value.records["worker:CP-201"] = record("worker", "CP-201", {
    pauseKind: "<img src=x onerror=window.pwned=1>",
    sessionId: "sess_worker",
  });
  save(value);
  const { page, errors } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("worker"),
  );
  await page
    .locator(".control-task")
    .getByText(/<img src=x/)
    .waitFor();
  expect(await page.locator("#agent-detail img").count()).toBe(0);
  expect(
    await page.evaluate(() => (window as unknown as { pwned?: number }).pwned),
  ).toBeUndefined();
  expect(errors).toEqual([]);
  await page.close();
});

it("reuses one request id after a network failure, so a resubmit queues once", async () => {
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("builder"),
  );
  // Hold the supervisor back so the first command stays pending.
  clearInterval(ticker);
  ticker = undefined;
  const commands = join(dir, "commands");
  const pending = () =>
    readdirSync(commands).filter((n) => n.endsWith(".json"));
  for (const name of pending()) unlinkSync(join(commands, name));
  const sentIds: string[] = [];
  let failures = 1;
  await page.route("**/api/control", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    sentIds.push(body.requestId);
    if (failures-- > 0) {
      // The server gets it; the answer never reaches the page.
      await route.fetch();
      await route.abort("connectionreset");
    } else await route.continue();
  });
  try {
    await button(page, "Nudge").click();
    await page.locator("#control-note").fill("look again");
    const dialog = page.locator("dialog");
    await dialog.getByRole("button", { name: "Nudge", exact: true }).click();
    await page
      .locator("#control-error")
      .getByText(/The request may not have been queued/)
      .waitFor();
    // The dialog stays open and nothing was recorded, so a retry is offered.
    expect(await dialog.isVisible()).toBe(true);
    expect(pending()).toHaveLength(1);
    const answer = page.waitForResponse(
      (r) => r.url().endsWith("/api/control") && r.status() === 200,
    );
    await dialog.getByRole("button", { name: "Nudge", exact: true }).click();
    expect(((await (await answer).json()) as { replay?: boolean }).replay).toBe(
      true,
    );
    expect(sentIds).toHaveLength(2);
    expect(sentIds[0]).toBe(sentIds[1]);
    expect(sentIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(pending()).toHaveLength(1);
  } finally {
    await page.unroute("**/api/control");
    ticker = setInterval(fakeSupervisor, 80);
    await page.close();
  }
});

it("checks the control log after a network failure and does not offer a second attempt when it was recorded", async () => {
  nextOutcome = { outcome: "applied", code: "NOTICE_QUEUED" };
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("builder"),
  );
  let posts = 0;
  await page.route("**/api/control", async (route) => {
    posts += 1;
    // Queued, and the supervisor records it, but the answer is lost.
    await route.fetch();
    await page.waitForTimeout(500);
    await route.abort("connectionreset");
  });
  try {
    await button(page, "Nudge").click();
    await page.locator("#control-note").fill("recorded anyway");
    await page
      .locator("dialog")
      .getByRole("button", { name: "Nudge", exact: true })
      .click();
    await page
      .locator("#control-feedback")
      .getByText(/Applied: The note was queued/)
      .waitFor({ timeout: 15000 });
    expect(await page.locator("dialog").isVisible()).toBe(false);
    expect(posts).toBe(1);
  } finally {
    await page.unroute("**/api/control");
    await page.close();
  }
});

it("does not offer a delivered note again when its answer was lost and the dialog closed", async () => {
  nextOutcome = { outcome: "applied", code: "NOTICE_QUEUED" };
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    agentHash("builder"),
  );
  let deliver = () => {};
  const closed = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  await page.route("**/api/control", async (route) => {
    await closed;
    await route.fetch();
    await route.abort("connectionreset");
  });
  try {
    await button(page, "Nudge").click();
    await page.locator("#control-note").fill("delivered once");
    await page
      .locator("dialog")
      .getByRole("button", { name: "Nudge", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await expect
      .poll(() => page.locator("dialog").isVisible(), { timeout: 5000 })
      .toBe(false);
    deliver();
    await page
      .locator("#control-feedback")
      .getByText(/Applied: The note was queued/)
      .waitFor({ timeout: 15000 });
    await button(page, "Nudge").click();
    expect(await page.locator("#control-note").inputValue()).toBe("");
  } finally {
    await page.unroute("**/api/control");
    await page.close();
  }
});

const openControls = (view: string) =>
  open(on, `token=${session}&controls=${controls.token}`, view);

it("keeps the answer of a control whose dialog was closed while it was sending", async () => {
  const { page } = await openControls(agentHash("builder"));
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route("**/api/control", async (route) => {
    await held;
    await route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ error: "x", code: "RATE_LIMITED" }),
    });
  });
  await button(page, "Pause").click();
  const dialog = page.locator("dialog.control-dialog");
  await dialog.getByRole("button", { name: "Pause", exact: true }).click();
  // Closing cannot take the request back, so the button stops saying it does.
  await dialog.getByRole("button", { name: "Close", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const feedback = page.locator("#control-feedback");
  await feedback.getByText(/^Sending: Pause · builder/).waitFor();
  release();
  await feedback
    .getByText(/^Not queued: Pause · builder\. Too many controls/)
    .waitFor();
  await page.close();
});

it("does not let a late answer close or change a later dialog", async () => {
  nextOutcome = { outcome: "applied", code: "HELD" };
  const { page } = await openControls(agentHash("builder"));
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route("**/api/control", async (route) => {
    await held;
    await route.continue();
  });
  await button(page, "Pause").click();
  const dialog = page.locator("dialog.control-dialog");
  await dialog.getByRole("button", { name: "Pause", exact: true }).click();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await button(page, "Nudge").click();
  await page.locator("#control-note").fill("a long note worth keeping");
  release();
  await page
    .locator("#control-feedback")
    .getByText(/Applied: The agent is now on hold/)
    .waitFor({ timeout: 15000 });
  expect(await dialog.isVisible()).toBe(true);
  expect(await page.locator("#control-title").textContent()).toBe("Nudge");
  expect(await page.locator("#control-note").inputValue()).toBe(
    "a long note worth keeping",
  );
  expect(await page.locator("#control-error").isVisible()).toBe(false);
  await page.close();
});

it("says so when a closed dialog's request was never confirmed or recorded", async () => {
  const { page } = await openControls(agentHash("builder"));
  await page.clock.install();
  await page.route("**/api/control", async (route) => {
    await new Promise((done) => setTimeout(done, 300));
    await route.abort("connectionreset");
  });
  await button(page, "Pause").click();
  const dialog = page.locator("dialog.control-dialog");
  await dialog.getByRole("button", { name: "Pause", exact: true }).click();
  await page.keyboard.press("Escape");
  const feedback = page.locator("#control-feedback");
  await feedback.getByText(/did not confirm this command/).waitFor();
  for (let i = 0; i < 80; i++) {
    await page.clock.runFor(600);
    if (/no outcome was recorded/.test((await feedback.textContent()) ?? ""))
      break;
    await new Promise((done) => setTimeout(done, 20));
  }
  expect(await feedback.textContent()).toMatch(
    /no outcome was recorded within 30 seconds\. The command may never have been queued/,
  );
  await page.close();
});

it("clears applied outcomes after a while but keeps refusals and the region", async () => {
  const { page } = await openControls(agentHash("builder"));
  // The region is there, empty, before anything is announced in it.
  await page.locator("#control-feedback").waitFor({ state: "attached" });
  expect(await page.locator("#control-feedback").textContent()).toBe("");
  const pause = async () => {
    await button(page, "Pause").click();
    await page
      .locator("dialog")
      .getByRole("button", { name: "Pause", exact: true })
      .click();
  };
  const items = page.locator(".control-item");
  nextOutcome = { outcome: "refused", code: "LIVE_OWNERSHIP" };
  await pause();
  await items.getByText(/Refused:/).waitFor({ timeout: 15000 });
  nextOutcome = { outcome: "applied", code: "HELD" };
  await pause();
  await items.getByText(/Applied:/).waitFor({ timeout: 15000 });
  await page.mouse.move(5, 5);
  await items
    .getByText(/Applied:/)
    .waitFor({ state: "detached", timeout: 15000 });
  expect(await items.count()).toBe(1);
  expect(await items.textContent()).toContain("Refused:");
  await page.close();
}, 60000);

it("submits the typed confirmation on Enter and keeps an unsent note", async () => {
  const { page, posts } = await openControls(agentHash("runner"));
  await button(page, "Cancel run").click();
  await page.locator("#control-typed").fill("wrong");
  await page.locator("#control-typed").press("Enter");
  await page
    .locator("#control-error")
    .getByText("Type runner to confirm")
    .waitFor();
  expect(posts).toEqual([]);
  nextOutcome = { outcome: "applied", code: "CANCEL_REQUESTED" };
  await page.locator("#control-typed").fill("runner");
  await page.locator("#control-typed").press("Enter");
  await page
    .locator("#control-feedback")
    .getByText(/Applied: Cancellation was requested/)
    .waitFor({ timeout: 15000 });

  await go(page, agentHash("builder"));
  await button(page, "Nudge").click();
  await page.locator("#control-note").fill("half a thought");
  await page.keyboard.press("Escape");
  await go(page, agentHash("worker"));
  await button(page, "Nudge").click();
  expect(await page.locator("#control-note").inputValue()).toBe("");
  await page.keyboard.press("Escape");
  await go(page, agentHash("builder"));
  await button(page, "Nudge").click();
  expect(await page.locator("#control-note").inputValue()).toBe(
    "half a thought",
  );
  nextOutcome = { outcome: "applied", code: "NOTICE_QUEUED" };
  await page.locator("dialog").getByRole("button", { name: "Nudge" }).click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  await button(page, "Nudge").click();
  expect(await page.locator("#control-note").inputValue()).toBe("");
  await page.close();
});

const withRequest = async (summary: unknown, check: () => Promise<void>) => {
  const before = load();
  save({
    ...before,
    records: {
      ...before.records,
      "builder:CP-101": { ...before.records["builder:CP-101"], summary },
    },
  });
  try {
    await check();
  } finally {
    save({ ...load(), records: before.records });
  }
};

it("shows what the agent asks in the decision row, the dialog and the agent pane", async () => {
  // Markup, a bidi override, a zero-width space and terminal controls.
  const hostile =
    "May I call <img src=x onerror=window.pwned=1> the \u202Eprod\u200B mail\u0007 provider?\nSecond line \u001b[31mred";
  const shownText =
    "May I call <img src=x onerror=window.pwned=1> the prod mail provider?\nSecond line [31mred";
  await withRequest(hostile, async () => {
    const { page, errors } = await openControls("/");
    const row = page.locator("#attention .decision-block .agent-request");
    await row.waitFor();
    expect(await row.locator(".agent-request-label").textContent()).toBe(
      "Agent's request",
    );
    expect(await row.locator(".agent-request-text").textContent()).toBe(
      shownText,
    );
    await button(page, approve).click();
    const dialog = page.locator("dialog.control-dialog");
    expect(await dialog.locator(".agent-request-text").textContent()).toBe(
      shownText,
    );
    const ids = ((await dialog.getAttribute("aria-describedby")) ?? "").split(
      " ",
    );
    expect(ids).toEqual(["control-request", "control-effect"]);
    expect(await dialog.locator("#control-request").textContent()).toContain(
      "May I call",
    );
    await page.keyboard.press("Escape");
    await go(page, agentHash("builder"));
    const pane = page.locator("#agent-detail .agent-request-text");
    await pane.waitFor();
    expect(await pane.textContent()).toBe(shownText);
    // A dialog without a decision describes only its effect.
    await button(page, "Nudge").click();
    expect(await dialog.getAttribute("aria-describedby")).toBe(
      "control-effect",
    );
    expect(await page.locator("#view-agents img, dialog img").count()).toBe(0);
    expect(
      await page.evaluate(
        () => (window as unknown as { pwned?: number }).pwned,
      ),
    ).toBeUndefined();
    expect(errors).toEqual([]);
    await page.close();
  });
});

it("shows the request on a read-only dashboard, without buttons", async () => {
  await withRequest("May I delete the old bucket?", async () => {
    const { page, errors, posts } = await open(off, `token=${session}`);
    const block = page.locator("#attention .decision-block");
    await block.getByText("May I delete the old bucket?").waitFor();
    expect(await block.textContent()).toContain("This page is read-only");
    // Only the command to run elsewhere can be copied.
    expect(await block.locator("button").allTextContents()).toEqual(["Copy"]);
    expect(await block.locator(".control-button").count()).toBe(0);
    await go(page, "/messages");
    await page
      .locator("#questions .decision-block h2")
      .getByText("Decisions waiting for you")
      .waitFor();
    await go(page, agentHash("builder"));
    await page
      .locator("#agent-detail .agent-request")
      .getByText("May I delete the old bucket?")
      .waitFor();
    expect(posts).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
  });
});

it("says in an open dialog that the decision was answered elsewhere, then moves focus on", async () => {
  await withRequest("May I?", async () => {
    const { page, errors } = await openControls("/");
    const before = load();
    const trigger = button(page, approve);
    expect(await trigger.textContent()).toBe("Approve");
    await trigger.click();
    const notice = page.locator("dialog.control-dialog [role=status]").first();
    expect(await notice.isVisible()).toBe(false);
    const {
      pauseKind: _k,
      pauseId: _p,
      ...answered
    } = before.records["builder:CP-101"] as Record<string, unknown>;
    save({
      ...load(),
      laneRev: { ...before.laneRev, builder: 5 },
      records: {
        ...before.records,
        "builder:CP-101": { ...answered, status: "idle" },
      },
    });
    await notice
      .getByText(/was answered or withdrawn while this was open/)
      .waitFor();
    await page.keyboard.press("Escape");
    // The button is gone: focus must not fall back to the top of the document.
    await trigger.waitFor({ state: "detached" });
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.id))
      .toBe("view-title");
    expect(errors).toEqual([]);
    await page.close();
  });
});

it("helps to check a cleanup, and drops a complaint once it is met", async () => {
  const before = load();
  // The fixture as it starts, whatever earlier tests left in the file.
  const fresh = state();
  save({
    ...before,
    held: fresh.held,
    records: {
      ...fresh.records,
      "worker:CP-201": {
        ...fresh.records["worker:CP-201"],
        cleanupUnverified: true,
      },
    },
  });
  try {
    const { page } = await openControls(agentHash("worker"));
    await button(page, "Confirm cleanup and retry").click();
    const dialog = page.locator("dialog.control-dialog");
    await dialog.getByText("crewplane status", { exact: true }).waitFor();
    // Only Linux can find the processes, so the page promises no more.
    expect(await dialog.textContent()).toContain(
      "On Linux it names processes this run started that are still alive, with their process IDs; on macOS it cannot find them, so look for them yourself with ps.",
    );
    expect(await dialog.locator(".control-facts").textContent()).toContain(
      `Worktree${root}`,
    );
    await page.keyboard.press("Escape");
    await go(page, agentHash("runner"));
    await button(page, "Cancel run").click();
    await dialog.getByRole("button", { name: "Cancel run" }).click();
    const typed = page.locator("#control-typed");
    expect(await typed.getAttribute("aria-invalid")).toBe("true");
    await typed.fill("runner");
    expect(await typed.getAttribute("aria-invalid")).toBeNull();
    expect(await page.locator("#control-error").isVisible()).toBe(false);
    await page.close();
  } finally {
    save(before);
  }
});

it("opens a decision on a small screen at the agent's request, not below it", async () => {
  await withRequest("May I run the migration? ".repeat(12), async () => {
    const { page } = await openControls("/");
    await page.setViewportSize({ width: 390, height: 420 });
    await button(page, approve).click();
    const dialog = page.locator("dialog.control-dialog");
    // The dialog is taller than the screen, or this would prove nothing.
    expect(
      await dialog.evaluate((node) => node.scrollHeight > node.clientHeight),
    ).toBe(true);
    expect(await dialog.evaluate((node) => node.scrollTop)).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe(
      "control-title",
    );
    await page.keyboard.press("Tab");
    expect(
      await dialog.evaluate((node) => node.contains(document.activeElement)),
    ).toBe(true);
    await page.close();
  });
});

it("keeps the confirm button of a dangerous control readable under the pointer", async () => {
  const { page } = await openControls(agentHash("runner"));
  await button(page, "Cancel run").click();
  const confirm = page.locator(
    ".control-dialog-actions .control-button.danger",
  );
  const colours = () =>
    confirm.evaluate((node) => {
      const style = getComputedStyle(node);
      return [style.color, style.backgroundColor];
    });
  const before = await colours();
  await confirm.hover();
  expect(await colours()).toEqual(before);
  await page.close();
});

it("cuts a very long request and says so, and says when there is none", async () => {
  await withRequest(`${"word ".repeat(1000)}end`, async () => {
    const { page } = await openControls("/");
    const row = page.locator("#attention .agent-request");
    await row.getByText(/was cut here/).waitFor();
    const text = row.locator(".agent-request-text");
    expect((await text.textContent())?.length).toBeLessThanOrEqual(2000);
    // Bounded on screen, and reachable by keyboard to scroll.
    expect((await text.boundingBox())?.height).toBeLessThan(300);
    expect(await text.getAttribute("tabindex")).toBe("0");
    await page.close();
  });
  await withRequest(" \u202E\n", async () => {
    const { page } = await openControls("/");
    const row = page.locator("#attention .agent-request");
    await row.getByText(/The agent gave no details/).waitFor();
    await button(page, approve).click();
    const dialog = page.locator("dialog.control-dialog");
    await dialog.getByRole("link", { name: "Messages of builder" }).click();
    await dialog.waitFor({ state: "hidden" });
    // The dialog closes before the browser reports the new address.
    await expect
      .poll(() => page.evaluate(() => window.crewplane.route))
      .toMatchObject({ view: "messages", params: { agent: "builder" } });
    await page.close();
  });
});

it("says why an agent is paused above the controls, and keeps the table readable beside the pane", async () => {
  const before = load();
  save({
    ...before,
    records: {
      ...before.records,
      "worker:CP-201": record("worker", "CP-201", {
        pauseKind: "failure",
        reason: "CLI run failed (exit code 1); it wrote no error output",
        inputTokens: 1234567,
        inputTokensKnown: true,
      }),
    },
  });
  try {
    const { page } = await openControls(agentHash("worker"));
    await page.setViewportSize({ width: 1180, height: 900 });
    const callout = page.locator("#agent-detail .agent-callout");
    await callout
      .getByText(
        "Paused: CLI run failed (exit code 1); it wrote no error output",
      )
      .waitFor();
    // Positions are read in one step: a live update may redraw in between.
    await button(page, "Retry").first().waitFor();
    const [why, retry] = await page.evaluate(() => {
      const top = (node?: Element | null) => node?.getBoundingClientRect().top;
      return [
        top(document.querySelector("#agent-detail .agent-callout")),
        top(
          [...document.querySelectorAll("button")].find(
            (node) => node.textContent?.trim() === "Retry",
          ),
        ),
      ];
    });
    expect(retry).toBeGreaterThan(0);
    expect(why).toBeLessThan(retry ?? 0);
    expect(
      await callout
        .getByRole("link", { name: "See its runs" })
        .getAttribute("href"),
    ).toBe("#/runs?lane=worker");
    // Said once, not again in the process facts.
    expect(
      await page.locator("#agent-detail").getByText("CLI run failed").count(),
    ).toBe(1);
    await page
      .locator("#agent-detail")
      .getByText("1,234,567", { exact: true })
      .waitFor();
    // Names and task ids stay on one line next to the open pane.
    const heights = await page
      .locator(".agents-table td[data-label=Agent] a, .agents-table td a.mono")
      .evaluateAll((cells) =>
        cells.map((cell) => cell.getBoundingClientRect().height),
      );
    expect(heights.length).toBeGreaterThan(0);
    for (const height of heights) expect(height).toBeLessThan(24);
    expect(
      await page.locator(".agents-table th[data-label=Model]").isVisible(),
    ).toBe(false);
    await page.locator("#agent-detail .close-link").click();
    await page.locator(".agents-table th[data-label=Model]").waitFor();
    await page.close();
  } finally {
    save({ ...load(), records: before.records });
  }
});

it("goes on at the timeline once the cancelled run is gone", async () => {
  save(state());
  nextOutcome = { outcome: "applied", code: "CANCEL_REQUESTED" };
  const { page } = await open(
    on,
    `token=${session}&controls=${controls.token}`,
    `/runs?run=${run}`,
  );
  const cancel = page
    .locator("#run-actions")
    .getByRole("button", { name: "Cancel run" });
  await cancel.waitFor({ timeout: 15000 });
  await cancel.click();
  const dialog = page.locator("dialog[open]");
  await dialog.locator("#control-typed").fill("runner");
  await dialog.getByRole("button", { name: "Cancel run" }).click();
  await dialog.waitFor({ state: "hidden" });
  const current = load();
  const record = current.records["runner:CP-301"];
  record.status = "paused";
  delete (record as { pid?: number }).pid;
  save(current);
  await cancel.waitFor({ state: "detached" });
  expect(await page.evaluate(() => document.activeElement?.id)).toBe(
    "timeline-heading",
  );
  save(state());
  await page.close();
}, 40000);
