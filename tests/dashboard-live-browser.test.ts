import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main as coordination } from "../src/engine/agents.ts";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import {
  failOnConsoleErrors,
  withoutInjectedFailures,
} from "./support/console-errors.ts";

// Live-update behaviour that needs a real browser against a real HTTP server
// (source execution; tests/dashboard-browser.test.ts covers the compiled
// executable). Timings the page would otherwise take from a user (reconnect
// backoff, the hidden-tab grace period) are injected through
// window.crewplaneLiveTuning before the page script runs.
const bin = resolve("dist/crewplane");
let browser: Browser;
let root = "";
let base = "";
let token = "";
let server: ReturnType<typeof createDashboard>;
const cleanup: string[] = [];

const send = (text: string) =>
  coordination(
    [
      "send",
      "--agent",
      "captain",
      "--to",
      "all",
      "--kind",
      "update",
      "--text",
      text,
    ],
    root,
  );

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-live-browser-")));
  cleanup.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  await coordination(["init"], root);
  await send("first synthetic message");
  token = newSessionToken();
  server = createDashboard(root, {
    session: { token },
    live: { intervalMs: 200, maxIntervalMs: 1000 },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
}, 60000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => {
    if (!server) return done();
    server.close(() => done());
  });
  for (const path of cleanup) rmSync(path, { recursive: true, force: true });
});

interface Tuning {
  backoffBaseMs?: number;
  backoffCapMs?: number;
  hiddenGraceMs?: number;
  hiddenPollMs?: number;
  stableMs?: number;
}
async function open(tuning: Tuning = {}, hash = "") {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 900 },
  });
  await page.addInitScript((value) => {
    (
      window as unknown as { crewplaneLiveTuning: unknown }
    ).crewplaneLiveTuning = value;
  }, tuning);
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  await page.goto(`${base}#token=${token}`);
  if (hash) await page.goto(`${base}${hash}`);
  return { page, errors };
}
const mode = (page: Page) =>
  page.locator("#connection-wrap").getAttribute("data-mode");
const modeIs = (page: Page, value: string, timeout = 15000) =>
  page.locator(`#connection-wrap[data-mode="${value}"]`).waitFor({ timeout });
async function until(check: () => Promise<boolean>, label: string, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const snapshotBody = async () =>
  (
    await fetch(`${base}api/snapshot`, {
      headers: { "x-crewplane-session": token },
    })
  ).text();

it("ignores a pushed snapshot older than the one already shown", async () => {
  // A poll answered before the stream's first event; the stream then carries
  // an earlier read of the board. "Checked" must not go back in time.
  const real = JSON.parse(await snapshotBody()) as Record<string, unknown>;
  const old = new Date(Date.parse(String(real.updatedAt)) - 3600_000);
  const stale = JSON.stringify({ ...real, updatedAt: old.toISOString() });
  const page = await browser.newPage({
    viewport: { width: 1200, height: 900 },
  });
  let served = 0;
  await page.route("**/api/events", async (route) => {
    served += 1;
    if (served > 1) return route.abort();
    await new Promise((done) => setTimeout(done, 1500));
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: `retry: 60000\n\nid: aaaaaaaa-1\nevent: snapshot\ndata: ${stale}\n\n`,
    });
  });
  // Every text "Checked" ever shows is recorded.
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __seen: string[] }).__seen = seen;
    addEventListener("DOMContentLoaded", () => {
      const node = document.getElementById("connection-time");
      if (node)
        new MutationObserver(() => seen.push(node.textContent ?? "")).observe(
          node,
          { childList: true, characterData: true, subtree: true },
        );
    });
  });
  const errors: string[] = [];
  failOnConsoleErrors(page, errors);
  await page.goto(`${base}#token=${token}`);
  await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
  // The stream has delivered its snapshot once the page asks again.
  await until(
    async () => served >= 2,
    "the stream to be delivered and reopened",
  );
  const oldTime = await page.evaluate(
    (iso) =>
      (
        window as unknown as {
          crewplane: { formatTime: (value: string) => string };
        }
      ).crewplane.formatTime(iso),
    old.toISOString(),
  );
  const seen = await page.evaluate(
    () => (window as unknown as { __seen: string[] }).__seen,
  );
  expect(seen.length).toBeGreaterThan(0);
  for (const text of seen) expect(text).not.toContain(oldTime);
  // The test aborts the stream's reconnects itself (a failure is logged only
  // when a reconnect happens inside the test's window).
  expect(withoutInjectedFailures(errors)).toEqual([]);
  await page.close();
}, 30000);

/**
 * The compiled executable serving a project, as `crewplane dashboard` does.
 * (Reading tens of thousands of files at once exhausts descriptors under
 * Node, which the executable's Bun runtime does not.)
 */
async function launch(project: string) {
  const port = await new Promise<number>((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
  let output = "";
  const child = spawn(
    bin,
    ["--project", project, "dashboard", "--port", String(port)],
    {
      env: { ...process.env, CREWPLANE_NO_AUTO_UPDATE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  const deadline = Date.now() + 15000;
  while (!/#token=[A-Za-z0-9_-]+/.test(output)) {
    if (Date.now() > deadline) throw new Error("dashboard did not start");
    await new Promise((done) => setTimeout(done, 50));
  }
  const url = /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(
    output,
  )?.[0] as string;
  return {
    url,
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise<void>((done) =>
        child.once("exit", () => done()),
      );
      child.kill("SIGTERM");
      await exited;
    },
  };
}

it("a board too large to push keeps one stream and bounded polling, truthfully labelled, then returns to live", async () => {
  // Messages are bounded in the snapshot (the newest few hundred plus what is
  // open; see docs/CONTRACTS.md), so they can no longer exceed the stream's
  // 8 MiB cap. Task cards still can: each is carried whole (up to 1 MiB), so
  // ten of nearly 1 MB each make a snapshot of about 10 MB.
  const big = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-live-big-")));
  cleanup.push(big);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: big, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(big, "seed.txt"), "seed\n");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  await coordination(["init"], big);
  mkdirSync(join(big, "tasks"));
  const cards: string[] = [];
  for (let i = 0; i < 10; i++) {
    const card = join(big, "tasks", `BIG-${String(i).padStart(2, "0")}.md`);
    writeFileSync(card, `# Big card ${i}\n${"z".repeat(1_000_000)}\n`);
    cards.push(card);
  }
  const dashboard = await launch(big);
  const page = await browser.newPage();
  try {
    // Every value the page ever gives its mode attribute, in order, and every
    // stream and snapshot request: so nothing is inferred from sampling.
    await page.addInitScript(() => {
      const seen: Array<string | null> = [];
      (window as unknown as { __modes: typeof seen }).__modes = seen;
      addEventListener("DOMContentLoaded", () => {
        const wrap = document.getElementById("connection-wrap");
        if (!wrap) return;
        new MutationObserver(() =>
          seen.push(wrap.getAttribute("data-mode")),
        ).observe(wrap, { attributes: true, attributeFilter: ["data-mode"] });
      });
    });
    // The poll timer is made fast and counted, so how many polls were allowed
    // is known from the page's own clock and not from how fast the server is.
    await page.addInitScript(() => {
      (
        window as unknown as { crewplaneLiveTuning: unknown }
      ).crewplaneLiveTuning = { pollMs: 200 };
      const ticks = { count: 0 };
      (window as unknown as { __ticks: typeof ticks }).__ticks = ticks;
      const original = window.setInterval.bind(window);
      window.setInterval = ((
        handler: TimerHandler,
        delay?: number,
        ...rest: unknown[]
      ) =>
        original(
          delay === 200
            ? (...args: unknown[]) => {
                ticks.count += 1;
                if (typeof handler === "function") handler(...args);
              }
            : handler,
          delay,
          ...rest,
        )) as typeof window.setInterval;
    });
    const counts = { events: 0, snapshots: 0, inFlight: 0, overlap: 0 };
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname === "/api/events") counts.events += 1;
      if (pathname === "/api/snapshot") {
        counts.snapshots += 1;
        counts.inFlight += 1;
        counts.overlap = Math.max(counts.overlap, counts.inFlight);
      }
    });
    const done = (request: { url(): string }) => {
      if (new URL(request.url()).pathname === "/api/snapshot")
        counts.inFlight -= 1;
    };
    page.on("requestfinished", done);
    page.on("requestfailed", done);
    const ticks = () =>
      page.evaluate(
        () =>
          (window as unknown as { __ticks: { count: number } }).__ticks.count,
      );
    await page.goto(dashboard.url);
    await page.locator("#connection").filter({ hasText: "Live" }).waitFor();
    // The server's `resync` (the board is too large to push) makes it
    // "polling": the page records it, so no other reason can pass for it.
    await page.locator('#connection-wrap[data-resync="1"]').waitFor({
      timeout: 90000,
    });
    await modeIs(page, "polling", 90000);
    // The page keeps polling the snapshot (two more answered polls), and at no
    // point has it claimed live updates.
    const polled = counts.snapshots;
    await until(
      async () => counts.snapshots >= polled + 2,
      "two more snapshot polls",
      60000,
    );
    const modes = await page.evaluate(
      () => (window as unknown as { __modes: unknown[] }).__modes,
    );
    expect(modes).toContain("polling");
    expect(modes).not.toContain("live");
    // One stream, opened once and never reconnected; one resync marker.
    expect(counts.events).toBe(1);
    expect(
      await page.locator("#connection-wrap").getAttribute("data-resync"),
    ).toBe("1");
    // Polls are bounded by the page's own timer, never overlap, and a slow
    // answer skips ticks instead of queueing requests: at most the first load
    // plus one request per tick.
    expect(counts.overlap).toBe(1);
    expect(counts.snapshots).toBeLessThanOrEqual((await ticks()) + 1);
    expect(await page.locator("#connection").textContent()).toBe("Live");
    expect(await page.locator("#error").isVisible()).toBe(false);
    // The board shrinks: the same stream pushes a snapshot and the page is live.
    for (const card of cards) unlinkSync(card);
    await modeIs(page, "live", 90000);
    expect(counts.events).toBe(1);
    expect(counts.overlap).toBe(1);
    expect(
      await page.locator("#connection-wrap").getAttribute("data-resync"),
    ).toBe("1");
  } finally {
    await page.close();
    await dashboard.stop();
  }
}, 240000);

it("a snapshot that fails to render keeps the banner, is asked for again from scratch and clears once it renders", async () => {
  const good = JSON.parse(await snapshotBody()) as Record<string, unknown>;
  const stream = (id: string, snapshot: unknown, ping?: unknown) =>
    `retry: 3000\n\n${ping === undefined ? "" : `event: ping\ndata: ${JSON.stringify(ping)}\n\n`}id: ${id}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
  const seenIds: Array<string | undefined> = [];
  let calls = 0;
  const { page } = await open({ backoffBaseMs: 100, backoffCapMs: 200 });
  await page.close();
  const fresh = await browser.newPage();
  await fresh.addInitScript(() => {
    (
      window as unknown as { crewplaneLiveTuning: unknown }
    ).crewplaneLiveTuning = { backoffBaseMs: 100, backoffCapMs: 200 };
  });
  // The retry (call 3) renders a good snapshot, which clears the banner. It is
  // held until the test has looked at the failed state, so how slowly the test
  // runs cannot decide whether the "Disconnected" state is still there.
  let releaseRetry: (() => void) | undefined;
  const retryHeld = new Promise<void>((done) => {
    releaseRetry = done;
  });
  await fresh.route("**/api/events", async (route) => {
    calls += 1;
    seenIds.push(route.request().headers()["last-event-id"]);
    const n = calls;
    if (n >= 3) await retryHeld;
    // 1: renders. 2: fails to render (and is followed by a heartbeat naming
    // it). 3 and later: renders again.
    const body =
      n === 2
        ? stream(
            "aaaaaaaa-2",
            { ...good, tasks: 5, lanes: null },
            {
              at: new Date().toISOString(),
              id: "aaaaaaaa-2",
              kind: "snapshot",
            },
          )
        : stream(`aaaaaaaa-${n}`, good);
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body,
    });
  });
  await fresh.goto(`${base}#token=${token}`);
  await fresh.locator("#error").filter({ hasText: "Render failed" }).waitFor();
  // The heartbeat that named the failed snapshot must not have turned the
  // page back to Live, and nothing else can until the retry is released.
  expect(await fresh.locator("#connection").textContent()).toBe("Disconnected");
  expect(await fresh.locator("#error").textContent()).toContain(
    "Render failed",
  );
  await until(async () => calls >= 3, "stream retried");
  expect(await fresh.locator("#connection").textContent()).toBe("Disconnected");
  releaseRetry?.();
  // The failed event was never remembered: the retry presents no id.
  expect(seenIds[2]).toBeUndefined();
  await fresh.locator("#error").waitFor({ state: "hidden", timeout: 15000 });
  await fresh.close();
}, 60000);

it("a poll that began before a pushed snapshot cannot overwrite it", async () => {
  const { page, errors } = await open({}, "#/messages?filter=all");
  await modeIs(page, "live");
  await page
    .locator("#messages")
    .filter({ hasText: "first synthetic message" })
    .waitFor();
  let release: (() => void) | undefined;
  const held = new Promise<void>((done) => {
    release = done;
  });
  let captured = false;
  await page.route("**/api/snapshot", async (route) => {
    // Take the board as it is now, then hold the answer back.
    const response = await route.fetch();
    const body = await response.text();
    captured = true;
    await held;
    await route.fulfill({ response, body });
  });
  await page.locator("#refresh").click();
  await until(async () => captured, "poll started");
  await send("pushed after the poll began");
  await page
    .locator("#messages")
    .filter({ hasText: "pushed after the poll began" })
    .waitFor();
  release?.();
  await new Promise((done) => setTimeout(done, 500));
  expect(await page.locator("#messages").textContent()).toContain(
    "pushed after the poll began",
  );
  expect(errors).toEqual([]);
  await page.close();
}, 60000);

it("a tab hidden past the grace period closes its stream, polls nothing while hidden and reopens with a refresh when shown", async () => {
  const { page, errors } = await open({ hiddenGraceMs: 300 });
  await modeIs(page, "live");
  const log: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === "/api/events" || pathname === "/api/snapshot")
      log.push(pathname);
  });
  let streamClosed = false;
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).pathname === "/api/events") streamClosed = true;
  });
  const setHidden = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => value,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  // A short absence is not enough to give up the slot, and returning to a
  // live page does not poll.
  // Hide and show inside ONE page task: the page's own 100 ms timer is always
  // due before its 300 ms grace timer, so the absence is shorter than the
  // grace however slow the test process is (two round trips from here are not).
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        const set = (value: boolean) => {
          Object.defineProperty(document, "hidden", {
            configurable: true,
            get: () => value,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        };
        set(true);
        setTimeout(() => {
          set(false);
          done();
        }, 100);
      }),
  );
  // Past the grace period (300 ms), so a wrongly closed stream would show.
  await new Promise((done) => setTimeout(done, 600));
  expect(streamClosed).toBe(false);
  expect(log).toEqual([]);
  expect(await mode(page)).toBe("live");
  // A long one closes the stream.
  await setHidden(true);
  await until(async () => streamClosed, "stream closed while hidden");
  expect(await mode(page)).toBe("polling");
  await new Promise((done) => setTimeout(done, 1500));
  expect(log).toEqual([]); // no reconnect, no poll while hidden
  await setHidden(false);
  await until(async () => log.includes("/api/events"), "stream reopened");
  expect(log).toContain("/api/snapshot"); // immediate refresh
  await modeIs(page, "live");
  expect(errors).toEqual([]);
  await page.close();
}, 60000);

it("hidden tabs: alerts on keep a slow snapshot poll that stops when alerts go off; alerts off adds no requests", async () => {
  const run = async (alerts: boolean) => {
    const { page, errors } = await open({
      hiddenGraceMs: 200,
      hiddenPollMs: 300,
    });
    if (alerts)
      await page.evaluate(() =>
        window.localStorage.setItem(
          "crewplane.alerts",
          JSON.stringify({ badge: true }),
        ),
      );
    await page.reload();
    await modeIs(page, "live");
    const snapshots: number[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/snapshot")
        snapshots.push(Date.now());
    });
    const setHidden = (hidden: boolean) =>
      page.evaluate((value) => {
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => value,
        });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => (value ? "hidden" : "visible"),
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
    await setHidden(true);
    await modeIs(page, "polling");
    return { page, errors, snapshots, setHidden };
  };
  // Alerts off: a hidden tab asks for nothing, however long it waits.
  const off = await run(false);
  await new Promise((done) => setTimeout(done, 1800));
  expect(off.snapshots).toEqual([]);
  expect(off.errors).toEqual([]);
  await off.page.close();
  // Alerts on: it keeps reading, about every hiddenPollMs (+-20%).
  const on = await run(true);
  await until(async () => on.snapshots.length >= 3, "hidden alert polls");
  // Switching alerts off (in the Preferences dialog) stops the poll.
  await on.setHidden(false);
  await on.page.locator("#prefs-open").click();
  await on.page.getByLabel("Show a count in the tab title").uncheck();
  await on.page.keyboard.press("Escape");
  await on.setHidden(true);
  await new Promise((done) => setTimeout(done, 400));
  const before = on.snapshots.length;
  await new Promise((done) => setTimeout(done, 1500));
  expect(on.snapshots.length).toBe(before);
  expect(on.errors).toEqual([]);
  await on.page.close();
}, 60000);

it("hidden tabs: turning alerts off in one tab stops the hidden poll of another tab", async () => {
  const context = await browser.newContext({
    viewport: { width: 1200, height: 900 },
  });
  const tuning = { hiddenGraceMs: 200, hiddenPollMs: 300 };
  const errors: string[] = [];
  const tab = async () => {
    const page = await context.newPage();
    await page.addInitScript((value) => {
      (
        window as unknown as { crewplaneLiveTuning: unknown }
      ).crewplaneLiveTuning = value;
    }, tuning);
    failOnConsoleErrors(page, errors);
    await page.goto(`${base}#token=${token}`);
    return page;
  };
  const a = await tab();
  await a.evaluate(() =>
    window.localStorage.setItem(
      "crewplane.alerts",
      JSON.stringify({ badge: true }),
    ),
  );
  await a.reload();
  await modeIs(a, "live");
  const b = await tab();
  await modeIs(b, "live");
  const snapshots: number[] = [];
  b.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/snapshot")
      snapshots.push(Date.now());
  });
  await b.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await modeIs(b, "polling");
  await until(async () => snapshots.length >= 3, "hidden alert polls in tab B");
  // Tab A turns the alerts off; tab B hears about it through storage.
  await a.locator("#prefs-open").click();
  await a.getByLabel("Show a count in the tab title").uncheck();
  await a.keyboard.press("Escape");
  await new Promise((done) => setTimeout(done, 600));
  const before = snapshots.length;
  await new Promise((done) => setTimeout(done, 1800));
  expect(snapshots.length).toBe(before);
  expect(errors).toEqual([]);
  await context.close();
}, 60000);

it("clicking a desktop alert focuses the tab and opens the fixed view for its category", async () => {
  const { page, errors } = await open();
  await page.evaluate(() => {
    window.localStorage.setItem(
      "crewplane.alerts",
      JSON.stringify({ desktop: true, whenVisible: true }),
    );
  });
  await page.reload();
  await modeIs(page, "live");
  await page.evaluate(() => {
    const made: unknown[] = [];
    class FakeNotification {
      static permission = "granted";
      closed = false;
      onclick: null | (() => void) = null;
      constructor() {
        made.push(this);
      }
      close() {
        this.closed = true;
      }
    }
    Object.assign(window, { Notification: FakeNotification, made });
  });
  await coordination(
    [
      "send",
      "--agent",
      "captain",
      "--to",
      "all",
      "--kind",
      "question",
      "--text",
      "a synthetic question for the alert click test",
    ],
    root,
  );
  await until(
    async () =>
      (await page.evaluate(
        () => (window as unknown as { made: unknown[] }).made.length,
      )) > 0,
    "a desktop alert",
  );
  await page.evaluate(() => {
    const made = (window as unknown as { made: { onclick: () => void }[] })
      .made;
    made[0]?.onclick();
  });
  await until(
    async () =>
      (await page.evaluate(() => window.location.hash)) ===
      "#/messages?filter=open",
    "navigation to the open questions",
  );
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { made: { closed: boolean }[] }).made[0]?.closed,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
  await page.close();
}, 60000);
