import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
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
import { loadedScheduling } from "../src/engine/scheduling.ts";
import type { Config } from "../src/engine/supervisor.ts";

// What the overview claims must be true now: no old monitor snapshot, no
// cancelled card as completed, and every agent or task that cannot run named.
const stateBase = mkdtempSync(join(tmpdir(), "crewplane-attention-ui-state-"));
const session = newSessionToken();
let browser: Browser;
let server: ReturnType<typeof createDashboard>;
let root = "";
let url = "";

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

beforeAll(async () => {
  vi.stubEnv("CREWPLANE_STATE_DIR", stateBase);
  vi.stubEnv("CREWPLANE_CACHE_DIR", join(stateBase, "cache"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-attention-ui-")));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(root, "tasks"));
  for (const [id, text] of [
    ["T1", "# T1: excluded work\nOwner: worker\n"],
    ["T8", "# T8: dropped idea\nOwner: worker\nStatus: cancelled\n"],
    ["T9", "# T9: finished by hand\nOwner: worker\nStatus: done\n"],
  ])
    writeFileSync(join(root, "tasks", `${id}.md`), text as string);
  git("add", ".");
  git("commit", "-qm", "test: seed");
  await coordination(["init"], root);
  await coordination(
    [
      "assign",
      "--agent",
      "coordinator",
      "--task",
      "T1",
      "--owner",
      "worker",
    ].concat(["--ref", "HEAD", "--text", "Synthetic"]),
    root,
  );
  const store = join(root, ".crewplane-state");
  mkdirSync(join(store, "monitor"), { recursive: true });
  writeFileSync(
    join(store, "monitor", "latest.json"),
    JSON.stringify({
      running: false,
      checkedAt: new Date().toISOString(),
      intervalSeconds: 30,
      alerts: [
        {
          key: "T1:unclaimed",
          kind: "unclaimed",
          agent: "worker",
          task: "T1",
          text: "OLD MONITOR ALERT",
        },
      ],
      error: null,
    }),
  );
  const dir = controlDirectory(root);
  await ensureControlDirectory(dir);
  const lane = { enabled: true, harness: "codex" };
  const config = {
    version: 1,
    root,
    // Not the running Node: where that lives in a directory others can write
    // (CI), its safety is itself a problem the overview lists.
    binary: "/bin/sh",
    allowedTasks: [],
    maxParallel: 2,
    intervalSeconds: 60,
    maxRunMinutes: 10,
    maxRunsPerHour: 2,
    confirmedStoppedAt: "2026-01-01T00:00:00.000Z",
    lanes: { coordinator: lane, worker: lane, broken: lane },
  } as unknown as Config;
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const now = Date.now();
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 2,
      running: true,
      checkedAt: new Date().toISOString(),
      pid: process.pid,
      generation: "gen-attention",
      draining: false,
      held: ["coordinator"],
      commands: [],
      notices: {},
      scheduling: loadedScheduling(config),
      records: {
        worker: record("worker", { runs: [now - 120000, now - 60000] }),
        broken: record("broken", {
          status: "paused",
          pauseKind: "failure",
          reason: "Synthetic failure",
        }),
        // Asked for a decision, then held: the hold must be listed as well.
        coordinator: record("coordinator", {
          status: "paused",
          pauseKind: "decision",
          summary: "May I?",
        }),
      },
    }),
    { mode: 0o600 },
  );
  server = createDashboard(root, { session: { token: session } });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#token=${session}`;
  browser = await chromium.launch();
}, 60000);
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((done) => server?.close(() => done()));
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
    await page.screenshot({
      path: join(process.env.SHOTS, `${name}.png`),
      fullPage: true,
    });
};

it("lists what needs attention now, failures first", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  try {
    await page.goto(url);
    const attention = page.locator("#attention");
    await attention.getByText("broken stopped after a failure").waitFor();
    const titles = await attention
      .locator(".attention-title")
      .allTextContents();
    expect(titles).toEqual([
      "broken stopped after a failure",
      "T1 is assigned but no agent may run it",
      "coordinator is paused",
      "worker has reached its hourly run limit",
    ]);
    await shot(page, "attention");
    const tile = (label: string) =>
      page.locator("#metrics .metric", { hasText: label }).locator("strong");
    expect(await tile("Completed").textContent()).toBe("1");
    await go(page, "#/system");
    await page.getByText(/true at its last check and may be over/).waitFor();
  } finally {
    await page.close();
  }
}, 60000);

it("tells a cancelled card from a finished and an accepted one", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  try {
    await page.goto(url);
    await go(page, "#/tasks?state=cancelled");
    const column = page.locator("#tasks .column", { hasText: "Cancelled" });
    await column.getByText("T8", { exact: true }).waitFor();
    await expect
      .poll(() => page.locator("#tasks").textContent(), { timeout: 20000 })
      .not.toContain("T9");
    await go(page, "#/tasks?task=T9");
    await page.getByText(/no accepted work is recorded/).waitFor();
    await go(page, "#/tasks?task=T8");
    await page
      .getByText("The task card says this work was cancelled")
      .waitFor();
    await shot(page, "cancelled");
  } finally {
    await page.close();
  }
}, 60000);

it("shows an agent at its hourly limit as limited, not idle", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  try {
    await page.goto(url);
    await go(page, "#/agents?agent=worker");
    const detail = page.locator("#agent-detail");
    await detail.getByText("Hourly limit", { exact: true }).waitFor();
    await detail
      .getByText(/Hourly run limit reached. It starts nothing before/)
      .waitFor();
    await shot(page, "limited");
  } finally {
    await page.close();
  }
}, 60000);
