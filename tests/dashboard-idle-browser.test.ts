import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import { serve } from "../src/engine/supervisor.ts";

// A running supervisor stamps its state every second. On a board where nothing
// happens the page must stay as it is, so that text can be selected and read,
// and must still show that the supervisor is alive. IDLE_SECONDS=60 measures a
// whole minute with the real timings.
const idleSeconds = Number(process.env.IDLE_SECONDS ?? 4);
const stateBase = mkdtempSync(join(tmpdir(), "crewplane-idle-state-"));
const token = newSessionToken();
const stop = new AbortController();
let supervisor: Promise<void>;
let browser: Browser;
let server: ReturnType<typeof createDashboard>;
let root = "";
let dir = "";
let base = "";
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const heartbeat = () =>
  JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).checkedAt as string;

beforeAll(async () => {
  vi.stubEnv("CREWPLANE_STATE_DIR", stateBase);
  vi.stubEnv("CREWPLANE_CACHE_DIR", join(stateBase, "cache"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-idle-")));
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
  const config = {
    version: 1,
    root,
    binary: process.execPath,
    allowedTasks: [],
    confirmedStoppedAt: new Date().toISOString(),
    maxParallel: 2,
    intervalSeconds: 1,
    maxRunMinutes: 10,
    maxRunsPerHour: 10,
    lanes: { runner: { enabled: true, harness: "codex" } },
  };
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  supervisor = serve(
    config as unknown as Parameters<typeof serve>[0],
    dir,
    stop.signal,
  );
  server = createDashboard(root, {
    session: { token },
    ...(process.env.IDLE_SECONDS ? {} : { live: { heartbeatMs: 1000 } }),
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
}, 60000);
afterAll(async () => {
  await browser?.close();
  stop.abort();
  await supervisor;
  server?.closeAllConnections();
  await new Promise<void>((done) => server?.close(() => done()));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(stateBase, { recursive: true, force: true });
});

/** Every value of a snapshot by its path, for a failure that says what moved. */
function leaves(value: unknown, path = "", into = new Map<string, string>()) {
  if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value))
      leaves(item, `${path}.${key}`, into);
  else into.set(path, JSON.stringify(value));
  return into;
}
/** What differs between each snapshot event and the one before it. */
function changes(events: Array<{ name: string; data: string }>) {
  const all = events
    .filter(({ name }) => name === "snapshot")
    .map(({ data }) => leaves(JSON.parse(data)));
  return all.slice(1).map((next, i) => {
    const last = all[i] ?? new Map<string, string>();
    return [...new Set([...last.keys(), ...next.keys()])]
      .filter((path) => last.get(path) !== next.get(path))
      .map((path) => `${path}: ${last.get(path)} -> ${next.get(path)}`);
  });
}
/**
 * Until the event stream has what the supervisor's first look at the board
 * found: it says "running" before that, and publishes the rest once.
 */
async function firstCheckPublished() {
  await expect
    .poll(
      async () =>
        (await eventsDuring(() => sleep(300))).some(
          ({ name, data }) =>
            name === "snapshot" && JSON.parse(data).headless.attention !== null,
        ),
      { timeout: 20000 },
    )
    .toBe(true);
}
/** The events a second client receives while `during` runs. */
async function eventsDuring(during: () => Promise<void>) {
  const close = new AbortController();
  const response = await fetch(`${base}api/events`, {
    headers: { "x-crewplane-session": token },
    signal: close.signal,
  });
  let text = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>)
      text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  await during();
  close.abort();
  await reading;
  // The last part may have been cut off by the close.
  return text
    .split("\n\n")
    .slice(0, -1)
    .map((frame) => ({
      name: /^event: (\w+)$/m.exec(frame)?.[1] ?? "",
      data: /^data: (.*)$/m.exec(frame)?.[1] ?? "null",
    }));
}
async function openSystem(page: Page) {
  page.setDefaultTimeout(20000);
  await page.goto(`${base}#token=${token}`);
  await page.goto(`${base}#/system`);
  await page.locator("#headless-note dt", { hasText: "Last check" }).waitFor();
  await page.locator("#headless-status", { hasText: "running" }).waitFor();
}
const select = (page: Page) =>
  page.evaluate(() => {
    const term = [...document.querySelectorAll("#headless-note dt")].find(
      (node) => node.textContent === "Held agents",
    ) as HTMLElement;
    term.dataset.untouched = "yes";
    getSelection()?.selectAllChildren(term);
  });
const survived = (page: Page) =>
  page.evaluate(() => [
    getSelection()?.toString(),
    document.querySelectorAll("[data-untouched]").length,
  ]);
const lastCheck = (page: Page) =>
  page
    .locator('#headless-note time[data-heartbeat="checkedAt"]')
    .getAttribute("datetime");

it("pushes nothing and leaves the page alone while a supervisor idles", async () => {
  const page = await browser.newPage();
  await openSystem(page);
  await page.locator('#connection-wrap[data-mode="live"]').waitFor();
  await firstCheckPublished();
  await sleep(1500);
  await select(page);
  const before = [heartbeat(), String(await lastCheck(page))];
  const events = await eventsDuring(() => sleep(idleSeconds * 1000));
  const snapshots = events.filter(({ name }) => name === "snapshot").length;
  if (process.env.IDLE_SECONDS)
    console.log(
      `${idleSeconds}s idle: ${JSON.stringify(events.map(({ name }) => name))}`,
    );
  // The one every client gets when it connects.
  expect(changes(events)).toEqual([]);
  expect(snapshots).toBe(1);
  expect(await survived(page)).toEqual(["Held agents", 1]);
  // The supervisor did work on, and the page says so.
  expect(heartbeat() > String(before[0])).toBe(true);
  expect(String(await lastCheck(page)) > String(before[1])).toBe(true);
  expect(await page.locator("#headless-note").textContent()).not.toContain(
    "not reported at",
  );
  await page.close();
}, 120000);

it("notices on a quiet board that a setup problem was solved", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(25000);
  await page.goto(`${base}#token=${token}`);
  await page.goto(`${base}#/setup`);
  const file = join(root, "crewplane.json");
  const problem = page.locator("#setup-body", {
    hasText: "crewplane.json does not exist",
  });
  await problem.waitFor();
  writeFileSync(file, '{"version":1}\n');
  await page.locator("#refresh").click();
  await problem.waitFor({ state: "detached" });
  rmSync(file);
  // Without a click: at the latest at the second look, 15 seconds later.
  await problem.waitFor();
  await page.close();
}, 60000);

it("leaves the page alone when it polls, too", async () => {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    (window as unknown as { crewplaneLiveTuning: object }).crewplaneLiveTuning =
      { pollMs: 300 };
  });
  await page.route("**/api/events", (route) => route.abort());
  await openSystem(page);
  await sleep(700);
  await select(page);
  const before = String(await lastCheck(page));
  await sleep(3000);
  expect(await survived(page)).toEqual(["Held agents", 1]);
  expect(String(await lastCheck(page)) > before).toBe(true);
  expect(await page.locator("#connection-wrap").getAttribute("data-mode")).toBe(
    "polling",
  );
  await page.close();
}, 60000);

it("pushes again once the heartbeat is too old, with nothing else changed", async () => {
  stop.abort();
  await supervisor;
  // Exactly what a supervisor that froze this moment leaves.
  const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  const page = await browser.newPage();
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      ...state,
      running: true,
      draining: false,
      checkedAt: new Date().toISOString(),
    }),
  );
  await openSystem(page);
  await page
    .locator("#headless-status", { hasText: "stale" })
    .waitFor({ timeout: 20000 });
  expect(await page.locator("#headless-note").textContent()).toContain(
    "The supervisor has stopped reporting.",
  );
  await page.close();
}, 60000);
