import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { controlDirectory, ensureControlDirectory } from "../src/control.ts";
import { main as coordination } from "../src/engine/agents.ts";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { processIdentity, recordOwnedRun } from "../src/run-ownership.ts";

// An operator must be able to see and halt agents from the page when the board
// cannot be read, and when the supervisor that launched them is gone.
const stateBase = mkdtempSync(join(tmpdir(), "crewplane-halt-ui-state-"));
const run = "1794100000001-00000000-0000-4000-8000-000000000001";
const session = newSessionToken();
const controls = { token: "33333333-3333-4333-8333-333333333333" };
let browser: Browser;
let server: ReturnType<typeof createDashboard>;
let agent: ChildProcess;
let root = "";
let dir = "";
let url = "";

const saveState = (extra: object, record: object) =>
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 2,
      running: true,
      checkedAt: new Date().toISOString(),
      pid: process.pid,
      generation: "gen-halt",
      draining: false,
      held: [],
      commands: [],
      notices: {},
      records: {
        "runner:T1": {
          key: "runner:T1",
          lane: "runner",
          task: "T1",
          cwd: root,
          harness: "codex",
          status: "running",
          reason: "x",
          seen: [],
          runs: [],
          noProgress: 0,
          inputTokens: 0,
          outputTokens: 0,
          runId: run,
          ...record,
        },
      },
      ...extra,
    }),
    { mode: 0o600 },
  );

beforeAll(async () => {
  vi.stubEnv("CREWPLANE_STATE_DIR", stateBase);
  vi.stubEnv("CREWPLANE_CACHE_DIR", join(stateBase, "cache"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-halt-ui-")));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "-q", "--allow-empty", "-m", "test: seed");
  await coordination(["init"], root);
  mkdirSync(join(root, "tasks"));
  writeFileSync(join(root, "tasks", "T1.md"), "# T1: synthetic card\n");
  dir = controlDirectory(root);
  await ensureControlDirectory(dir);
  mkdirSync(join(dir, "commands"), { mode: 0o700 });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      root,
      binary: process.execPath,
      allowedTasks: [],
      confirmedStoppedAt: "2026-01-01T00:00:00.000Z",
      maxParallel: 2,
      intervalSeconds: 10,
      maxRunMinutes: 10,
      maxRunsPerHour: 10,
      lanes: { runner: { enabled: true, harness: "codex" } },
    }),
  );
  server = createDashboard(root, {
    session: { token: session },
    controls,
    live: { intervalMs: 200, maxIntervalMs: 1000 },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#token=${session}&controls=${controls.token}`;
  browser = await chromium.launch();
}, 60000);
beforeEach(() => {
  agent = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
  });
  return () => {
    try {
      process.kill(-(agent.pid as number), "SIGKILL");
    } catch {
      /* ended by the test */
    }
  };
});
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((done) => server?.close(() => done()));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(stateBase, { recursive: true, force: true });
});

const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS)
    await page.screenshot({
      path: join(process.env.SHOTS, `${name}.png`),
      fullPage: true,
    });
};
const go = (page: Page, hash: string) =>
  page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
async function cancelRun(page: Page) {
  await go(page, "#/agents?agent=runner");
  await page.getByRole("button", { name: "Cancel run" }).first().click();
  await page.locator("#control-typed").fill("runner");
  await page
    .locator("dialog")
    .getByRole("button", { name: "Cancel run" })
    .click();
}

it("offers the controls on a page opened while the board cannot be read", async () => {
  const slow = { timeout: 20000 };
  const messages = join(root, ".crewplane-state", "messages");
  const pid = agent.pid as number;
  saveState({}, { pid, processGroupId: pid });
  // A live supervisor holds the lease, so the page's cancel is queued for it.
  const lease = join(dir, "watcher.lock");
  writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "live" }));
  renameSync(messages, `${messages}.kept`);
  writeFileSync(messages, "not a folder");
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  try {
    await page.goto(url);
    await page
      .locator("#attention")
      .getByText("The project board cannot be read")
      .waitFor();
    await expect
      .poll(() => page.locator("#error").textContent(), slow)
      .toContain("tasks and messages are not shown");
    // The dashboard answers; only the board cannot be read.
    expect(await page.locator("#connection").textContent()).toBe(
      "Board unreadable",
    );
    // Nothing is known about tasks, so no count claims that there are none.
    expect(await page.locator("#metrics").textContent()).toContain(
      "–Tracked tasks",
    );
    expect(await page.locator("#task-summary").textContent()).toBe(
      "Tasks are not shown.The project board cannot be read.",
    );
    await shot(page, "board");
    await go(page, "#/tasks");
    await page.locator("#tasks").getByText("Tasks are not shown.").waitFor();
    await go(page, "#/messages");
    await page.getByText("Messages are not shown.", { exact: true }).waitFor();
    await shot(page, "messages");
    await cancelRun(page);
    await expect
      .poll(() => readdirSync(join(dir, "commands")).length, slow)
      .toBe(1);
    const [name] = readdirSync(join(dir, "commands"));
    expect(
      JSON.parse(readFileSync(join(dir, "commands", name ?? ""), "utf8")),
    ).toMatchObject({ action: "cancel", lane: "runner", run });
    await page.keyboard.press("Escape");
    // The board comes back: the page becomes an ordinary one by itself.
    rmSync(messages);
    renameSync(`${messages}.kept`, messages);
    await go(page, "#/overview");
    await expect
      .poll(() => page.locator("#metrics").textContent(), slow)
      .toContain("1Tracked tasks");
    await expect.poll(() => page.locator("#error").isHidden(), slow).toBe(true);
  } finally {
    await page.close();
    rmSync(lease);
    rmSync(join(dir, "commands"), { recursive: true });
    mkdirSync(join(dir, "commands"), { mode: 0o700 });
  }
}, 90000);

it("reports agents left by a killed supervisor and ends one from the page", async () => {
  const pid = agent.pid as number;
  recordOwnedRun(dir, {
    version: 1,
    runId: run,
    lane: "runner",
    task: "T1",
    pid,
    identity: processIdentity(pid),
    launchedAt: new Date().toISOString(),
  });
  // A supervisor killed a while ago: its flag and an old heartbeat remain.
  saveState(
    { pid: 2 ** 22 + 12345, checkedAt: "2026-01-01T00:00:00.000Z" },
    { pid, processGroupId: pid },
  );
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  try {
    await page.goto(url);
    await page
      .locator("#attention")
      .getByText("1 agent is still running without a supervisor")
      .waitFor();
    expect(await page.locator("#metrics").textContent()).toContain(
      "1Running processes (1 unsupervised)",
    );
    await go(page, "#/system");
    const note = page.locator("#headless-note");
    await note.getByText(`runner on T1 (PID ${pid})`).waitFor();
    expect(await note.locator("code").allTextContents()).toEqual([
      "crewplane cancel --all true",
      "crewplane start",
    ]);
    await shot(page, "system");
    // Its own page says the same and offers only what somebody can apply.
    await go(page, "#/agents?agent=runner");
    const pane = page.locator("#agent-detail");
    await pane.getByRole("button", { name: "Cancel run" }).waitFor();
    expect(await pane.locator(".detail-tags").textContent()).toContain(
      "Unsupervised",
    );
    const callout = await pane.locator(".agent-callout").textContent();
    expect(callout).toContain(
      `It is still running without a supervisor (PID ${pid}).`,
    );
    expect(callout).toContain("No time limit applies to it");
    expect(callout).toContain("Cancel run ends it.");
    expect(
      await pane.locator(".control-actions button").allTextContents(),
    ).toEqual(["Pause", "Cancel run"]);
    await shot(page, "unsupervised-agent");
    await cancelRun(page);
    await page
      .locator("#control-feedback")
      .getByText(/still running without a supervisor and has been ended/)
      .waitFor();
    expect(() => process.kill(-pid, 0)).toThrow("ESRCH");
    expect(readdirSync(join(dir, "commands"))).toEqual([]);
    await go(page, "#/overview");
    await expect
      .poll(() => page.locator("#attention").textContent(), { timeout: 20000 })
      .not.toContain("without a supervisor");
  } finally {
    await page.close();
  }
}, 90000);

it("counts a running agent once whether its supervisor froze or was just killed", async () => {
  const pid = agent.pid as number;
  const lease = join(dir, "watcher.lock");
  // Frozen: it still holds its lease, but stopped reporting a while ago.
  writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "live" }));
  saveState(
    { checkedAt: new Date(Date.now() - 120000).toISOString() },
    { pid, processGroupId: pid },
  );
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  const metrics = () => page.locator("#metrics").textContent();
  try {
    await page.goto(url);
    await page
      .locator("#attention")
      .getByText(
        `runner is still running (PID ${pid}), but the supervisor is not reporting`,
      )
      .waitFor();
    expect(await metrics()).toContain(
      "1Running processes (1 not reported by the supervisor)",
    );
    // Killed this very second: the last heartbeat still looks current.
    recordOwnedRun(dir, {
      version: 1,
      runId: run,
      lane: "runner",
      task: "T1",
      pid,
      identity: processIdentity(pid),
      launchedAt: new Date().toISOString(),
    });
    rmSync(lease);
    saveState({ pid: 2 ** 22 + 12345 }, { pid, processGroupId: pid });
    await expect
      .poll(metrics, { timeout: 20000 })
      .toContain("1Running processes (1 unsupervised)");
    expect(await page.locator("#attention").textContent()).toContain(
      `runner on T1 (PID ${pid})`,
    );
  } finally {
    await page.close();
    rmSync(lease, { force: true });
  }
}, 90000);
