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

// What the page asks of its operator: only decisions somebody waits for, what
// an answer does, and whose move it is on every task.
const stateBase = mkdtempSync(join(tmpdir(), "crewplane-decisions-ui-state-"));
const session = newSessionToken();
const controls = { token: "55555555-5555-4555-8555-555555555556" };
const pauseIds = {
  builder: "00000000-0000-4000-8000-0000000000e1",
  reviewer: "00000000-0000-4000-8000-0000000000e2",
};
let browser: Browser;
let controlled: ReturnType<typeof createDashboard>;
let readOnly: ReturnType<typeof createDashboard>;
let root = "";
let dir = "";
let submitted = "";
let old = "";
const requests = { wrong: "", current: "" };

const board = (args: string[], cwd = root) =>
  coordination(args, cwd) as unknown as Promise<{ id: string }>;
const git = (args: string[], cwd = root) =>
  execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
const taskFile = (task: string, name: string) =>
  join(root, ".crewplane-state", "tasks", task, name);
const replace = (file: string, value: object) => {
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
};
const record = (lane: string, task: string, extra: object) => ({
  ...{ key: `${lane}:${task}`, lane, task, cwd: root, harness: "codex" },
  ...{ status: "paused", reason: "", seen: [], runs: [], noProgress: 0 },
  ...{ inputTokens: 0, outputTokens: 0 },
  startedAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const runId = "1794100000001-00000000-0000-4000-8000-000000000001";
const saveState = (reviewer: object = {}, extra: object = {}) =>
  replace(join(dir, "state.json"), {
    ...{ version: 2, running: true, checkedAt: new Date().toISOString() },
    ...{ pid: process.pid, generation: "gen-decisions", draining: false },
    ...{ held: [], commands: [], notices: {}, controlSeq: 0, controlLog: [] },
    laneRev: { builder: 1, reviewer: 1 },
    records: {
      b: record("builder", "T1", {
        pauseKind: "decision",
        pauseId: pauseIds.builder,
        summary: "May I drop the table?",
      }),
      r: record("reviewer", "T2", {
        harness: "pi",
        pauseKind: "decision",
        pauseId: pauseIds.reviewer,
        summary: "Two findings",
        runId,
        seen: [`review:${requests.current}`],
        ...reviewer,
      }),
      c: record("third", "T3", { pauseKind: "failure" }),
    },
    ...extra,
  });

beforeAll(async () => {
  vi.stubEnv("CREWPLANE_STATE_DIR", stateBase);
  vi.stubEnv("CREWPLANE_CACHE_DIR", join(stateBase, "cache"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-decisions-ui-")));
  git(["init", "-q", "--initial-branch=main"]);
  git(["config", "user.name", "Synthetic"]);
  git(["config", "user.email", "fixture@example.invalid"]);
  mkdirSync(join(root, "tasks"));
  const owners = { T1: "builder", T2: "second", T3: "third", T4: "other" };
  for (const [task, owner] of Object.entries(owners))
    writeFileSync(
      join(root, "tasks", `${task}.md`),
      `# ${task}: work\nOwner: ${owner}.\n`,
    );
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n.work/\n");
  git(["add", "."]);
  git(["commit", "-qm", "test: seed"]);
  old = git(["rev-parse", "HEAD"]);
  await board(["init"]);
  for (const task of ["T1", "T2", "T3"] as const)
    await board([
      ...["assign", "--agent", "coordinator", "--task", task],
      ...["--owner", owners[task], "--ref", "HEAD", "--text", "Synthetic"],
    ]);
  const work = join(root, ".work");
  git(["worktree", "add", "-q", "-b", "work", work]);
  await board(["claim", "--agent", "second", "--task", "T2"], work);
  writeFileSync(join(work, "work.txt"), "done\n");
  git(["add", "."], work);
  git(["commit", "-qm", "feat: work"], work);
  submitted = git(["rev-parse", "HEAD"], work);
  await board(
    [
      ...["status", "--agent", "second", "--task", "T2", "--state", "ready"],
      ...["--commit", submitted, "--text", "Done"],
    ],
    work,
  );
  const request = async (to: string, commit: string) =>
    (
      await board([
        ...["send", "--agent", "coordinator", "--to", to, "--kind", "request"],
        ...["--task", "T2", "--commit", commit, "--text", "Don't skip tests"],
      ])
    ).id;
  requests.wrong = await request("visual", old);
  requests.current = await request("reviewer", submitted);
  dir = controlDirectory(root);
  await ensureControlDirectory(dir);
  mkdirSync(join(dir, "commands"), { recursive: true, mode: 0o700 });
  const lane = { enabled: true, harness: "codex" };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      ...{
        version: 1,
        root,
        binary: "/bin/sh",
        binaries: { pi: "/bin/sh" },
        maxParallel: 2,
      },
      allowedTasks: ["T1", "T2", "T3", "T4"],
      ...{ intervalSeconds: 60, maxRunMinutes: 10, maxRunsPerHour: 10 },
      confirmedStoppedAt: "2026-01-01T00:00:00.000Z",
      lanes: {
        coordinator: { ...lane, enabled: false },
        ...{ builder: lane, second: lane, third: lane, other: lane },
        ...{
          visual: lane,
          reviewer: {
            enabled: true,
            harness: "pi",
            piPermissions: "no-tools",
            sessionEpoch: "pi-1",
          },
        },
      },
    }),
  );
  saveState();
  // Capped: after one slow read on a busy machine the next would otherwise wait
  // five times as long, past the time these tests allow.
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

async function open(server: typeof controlled, hash: string) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const token = server === controlled ? `&controls=${controls.token}` : "";
  const { port } = server.address() as AddressInfo;
  await page.goto(`http://127.0.0.1:${port}/#token=${session}${token}`);
  await page.locator("#loading").waitFor({ state: "hidden" });
  await go(page, hash);
  return page;
}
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
const text = (page: Page, selector: string) =>
  page.locator(selector).textContent();

it("stops offering a decision once its task moved, also in an open dialog", async () => {
  const page = await open(controlled, "#/overview");
  const plain = await open(readOnly, "#/overview");
  const file = taskFile("T1", "assignment.json");
  const assignment = JSON.parse(readFileSync(file, "utf8"));
  const asks = "builder · T1 needs an approval or denial";
  try {
    for (const p of [page, plain])
      await p.locator("#attention").getByText(asks).waitFor();
    await page
      .locator("#attention")
      .getByRole("button", { name: /^Approve/ })
      .click();
    await page.locator("#control-dialog").waitFor();
    expect(await text(page, "#control-note-help")).toContain(
      "The request and your note are then kept in a private file on this computer and shown in the Control log. Do not put secrets in the note.",
    );
    replace(file, { ...assignment, owner: "other" });
    await page
      .locator("#control-dialog")
      .getByText(/^This decision is closed/)
      .waitFor();
    await shot(page, "d-closed-dialog");
    await page.keyboard.press("Escape");
    for (const p of [page, plain])
      await p
        .locator("#attention")
        .getByText(asks)
        .waitFor({ state: "detached" });
    await go(page, "#/agents?agent=builder");
    await page.locator("#agent-detail").getByText("builder").first().waitFor();
    expect(
      await page
        .locator("#agent-detail")
        .getByRole("button", { name: /^(Approve|Deny)/ })
        .count(),
    ).toBe(0);
  } finally {
    replace(file, assignment);
    await page.context().close();
    await plain.context().close();
  }
}, 60000);

it("calls review findings what they are, and says when they are outdated", async () => {
  const page = await open(controlled, "#/overview");
  try {
    const attention = page.locator("#attention");
    await attention.getByText("Review findings from reviewer on T2").waitFor();
    await attention.getByText("Neither answer accepts T2.").waitFor();
    await shot(page, "d-findings");
    await attention.getByRole("button", { name: /^Take over/ }).click();
    expect(await text(page, "#control-dialog")).toContain(
      "The coordinator gets only your note, not the findings",
    );
    await shot(page, "d-findings-dialog");
    await page.keyboard.press("Escape");
    saveState({ seen: ["review:00000000-0000-4000-8000-00000000dead"] });
    await attention.getByText(/^Outdated: /).waitFor();
    await attention.getByRole("button", { name: /^Keep note/ }).waitFor();
    expect(
      await attention.getByRole("button", { name: /^Review again/ }).count(),
    ).toBe(0);
  } finally {
    saveState();
    await page.context().close();
  }
}, 60000);

it("says that a review will not start, and how to send it again", async () => {
  const page = await open(readOnly, "#/overview");
  try {
    const why = `Will not start: pinned to ${old.slice(0, 8)}, but T2 was submitted at ${submitted.slice(0, 8)}.`;
    await page.locator("#attention").getByText(why).waitFor();
    await go(page, `#/messages?filter=open&thread=${requests.wrong}`);
    await page.locator("#thread-detail").getByText(why).waitFor();
    expect(await text(page, ".answer-command .command-text")).toBe(
      `crewplane agents send --agent coordinator --to visual --kind request --task T2 --commit ${submitted} --text 'Don'\\''t skip tests'`,
    );
    await shot(page, "d-wrong-commit");
  } finally {
    await page.context().close();
  }
}, 60000);

it("takes a review the operator took over out of what needs attention", async () => {
  const page = await open(readOnly, "#/overview");
  const request = page
    .locator("#attention")
    .getByText("coordinator → reviewer");
  try {
    await request.waitFor();
    saveState({
      status: "idle",
      pauseKind: undefined,
      pauseId: undefined,
      takenOver: { requestId: requests.current, runId },
    });
    await request.waitFor({ state: "detached" });
    await go(page, `#/messages?filter=open&thread=${requests.current}`);
    await page
      .locator("#thread-detail")
      .getByText(/^You took over these findings/)
      .waitFor();
    await page.locator("#questions").getByText("Findings taken over").waitFor();
    await shot(page, "d-taken-over");
  } finally {
    saveState();
    await page.context().close();
  }
}, 60000);

it("says on every task whose move it is", async () => {
  const page = await open(readOnly, "#/tasks");
  try {
    const card = (id: string) => page.locator(`[data-task-id="${id}"]`);
    await card("T1").getByText("Needs your decision").waitFor();
    await card("T3").getByText("Agent failed").waitFor();
    await card("T4").getByText("Not assigned yet").waitFor();
    expect(await text(page, "#tasks")).not.toMatch(/\blane\b/i);
    await shot(page, "d-tasks");
    const detail = page.locator("#task-detail");
    await go(page, "#/tasks?task=T3");
    await detail.getByRole("link", { name: "See agent third" }).waitFor();
    await go(page, "#/tasks?task=T1");
    await detail.getByRole("link", { name: "Go to the decision" }).waitFor();
    await go(page, "#/tasks?task=T2");
    await detail
      .getByText(`git merge --ff-only ${submitted}`, { exact: true })
      .waitFor();
    expect(await detail.textContent()).toContain(
      "crewplane agents accept --agent coordinator --task T2 --commit HEAD --text 'What you checked'",
    );
    await shot(page, "d-accept");
    await go(page, "#/tasks?task=T4");
    await detail
      .getByText(/^crewplane agents assign .* --owner other/)
      .waitFor();
    await go(page, "#/overview");
    await page
      .locator("#attention")
      .getByText("T4 is not assigned", { exact: true })
      .waitFor();
  } finally {
    await page.context().close();
  }
}, 60000);

it("shows doctor's warnings and does not claim to be doctor", async () => {
  const page = await open(readOnly, "#/setup");
  await page.getByText(/crewplane doctor also checks the board/).waitFor();
  await page
    .getByText(/crewplane\.json does not exist/)
    .first()
    .waitFor();
  await shot(page, "d-setup");
  await page.context().close();
}, 60000);

it("shows in the Control log what was asked and answered, by keyboard and on a phone", async () => {
  const id = (n: number) => `00000000-0000-4000-8000-0000000000f${n}`;
  const entry = (seq: number, extra: object = {}) => ({
    ...{ id: id(seq), seq, action: "resolve", scope: "task", target: "T1" },
    ...{ outcome: "applied", code: "DENIED", at: "2026-01-02T00:00:00.000Z" },
    ...{ issuer: "cli", lane: "builder", ...extra },
  });
  saveState(
    {},
    {
      controlSeq: 4,
      controlLog: [
        entry(1, { lane: undefined }),
        entry(2),
        entry(3, { outcome: "refused", code: "DECISION_CLOSED" }),
        entry(4, { action: "nudge", target: "T2", lane: "second" }),
      ],
    },
  );
  const hostile = "<img src=x onerror=alert(1)>";
  mkdirSync(join(dir, "decisions"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "decisions", `${id(2)}.json`),
    JSON.stringify({
      ...{ version: 1, id: id(2), at: "2026-01-02T00:00:00.000Z" },
      ...{ issuer: "cli", lane: "builder", task: "T1", runId, code: "DENIED" },
      ...{ pauseId: pauseIds.builder, resolution: "deny" },
      question: { text: `May I drop it?\n${hostile}`, cut: true },
      note: { text: "Use Postgres.\n".repeat(60), cut: false },
    }),
    { mode: 0o600 },
  );
  const page = await open(readOnly, "#/audit");
  const requested: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/decision?")) requested.push(r.url());
  });
  try {
    await page
      .locator("#audit-list")
      .getByText("#2", { exact: true })
      .waitFor();
    await page.locator("#audit-lane").selectOption("builder");
    await page.locator("#audit-count").getByText("2 of 4").waitFor();
    expect(requested).toEqual([]);
    const pane = page.locator("#audit-detail");
    const row = page.getByRole("link", { name: "Open decision 2" });
    await row.focus();
    await page.keyboard.press("Enter");
    await pane.getByText("May I drop it?").waitFor();
    expect(requested).toHaveLength(1);
    // Nothing of the narrowed row runs into the next column.
    expect(
      await page
        .locator('#audit-list td[data-label="Command"] .cross-link')
        .evaluateAll(
          (links) =>
            links.length > 0 &&
            links.every(
              (a) =>
                a.getBoundingClientRect().right <=
                (a.closest("td")?.getBoundingClientRect().right ?? 0),
            ),
        ),
    ).toBe(true);
    const heading = (name: string) => pane.getByRole("heading", { name });
    await heading("Agent's request").waitFor();
    await heading("Operator's note").waitFor();
    const shown = await pane.textContent();
    for (const part of [hostile, "cut here", "Denied", "T1", runId])
      expect(shown).toContain(part);
    expect(await pane.locator("img").count()).toBe(0);
    // The answer arrived after the pane opened: the focus is still in it.
    expect(
      await page.evaluate(() => document.activeElement?.closest("aside")?.id),
    ).toBe("audit-detail");
    // The long note scrolls, so Tab must reach it.
    const note = pane.getByRole("group", { name: "Operator's note" });
    for (let i = 0; i < 12; i++) {
      if (await note.evaluate((n) => n === document.activeElement)) break;
      await page.keyboard.press("Tab");
    }
    expect(await note.evaluate((n) => n === document.activeElement)).toBe(true);
    await shot(page, "d-history");
    await page.setViewportSize({ width: 390, height: 844 });
    await heading("Operator's note").scrollIntoViewIfNeeded();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await shot(page, "d-history-phone");
    await go(page, "#/audit?seq=1");
    await pane.getByText(/are not recorded.*older Crewplane version/).waitFor();
    await go(page, "#/audit?seq=3");
    await pane.getByText(/its text was not kept/).waitFor();
    // Reading fails once: "Try again" keeps the focus in the details. The record
    // is written only after they were opened: they show it without a new visit.
    const file = join(dir, "decisions", `${id(2)}.json`);
    const record = readFileSync(file);
    rmSync(file);
    await page.route("**/control-log/decision?*", (r) => r.abort(), {
      times: 1,
    });
    await go(page, "#/audit?seq=2");
    await pane.getByRole("button", { name: "Try again" }).click();
    await pane.getByText(/are not recorded/).waitFor();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe(
      "audit-detail-title",
    );
    writeFileSync(file, record, { mode: 0o600 });
    await pane.getByText("May I drop it?").waitFor();
  } finally {
    saveState();
    rmSync(join(dir, "decisions"), { recursive: true, force: true });
    await page.context().close();
  }
}, 60000);
