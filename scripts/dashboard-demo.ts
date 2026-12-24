// Serves the real dashboard over a synthetic, realistic project, and captures
// every view as compressed WebP. Nothing here starts a harness, a supervisor or
// a provider: board records, supervisor state, traces and evidence are written
// as files and every value is invented.
//
//   bun scripts/dashboard-demo.ts                      serve until interrupted
//   bun scripts/dashboard-demo.ts --shots DIR          capture all views, then exit
//   bun scripts/dashboard-demo.ts --shots DIR --only overview,tasks
//   bun scripts/dashboard-demo.ts --assets DIR         serve this checkout's page
//                                                      files from DIR instead (to
//                                                      photograph another version)
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import type { Config } from "../src/contracts.ts";
import { controlDirectory, ensureControlDirectory } from "../src/control.ts";
import { main as coordination } from "../src/engine/agents.ts";
import { createDashboard, newSessionToken } from "../src/engine/dashboard.ts";
import { createEvidenceStore } from "../src/engine/evidence/store.ts";
import { createTraceStore } from "../src/engine/operational-traces.ts";
import { loadedScheduling } from "../src/engine/scheduling.ts";
import { validateConfig } from "../src/engine/supervisor.ts";
import { discoverProject } from "../src/project.ts";

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const minute = 60000;
const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * minute).toISOString();

const parent = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-demo-")));
// Control state must never land in the real home directory.
process.env.CREWPLANE_STATE_DIR = join(parent, "state");
const root = join(parent, "harbor-api");
mkdirSync(root);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const json = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
};

interface Card {
  id: string;
  owner: string;
  phase: string;
  title: string;
  goal: string;
  after?: string[];
  state?: "assigned" | "working" | "blocked" | "ready" | "accepted";
  report?: string;
  minutes?: number;
}
const cards: Card[] = [
  {
    id: "HB-201",
    owner: "atlas",
    phase: "foundation",
    title: "Split the request pipeline into middleware stages",
    goal: "Move auth, parsing and tracing out of the monolithic handler",
    state: "accepted",
    report: "Six stages extracted. Handler is 140 lines, was 910.",
    minutes: 1500,
  },
  {
    id: "HB-202",
    owner: "birch",
    phase: "foundation",
    title: "Add structured request logging",
    goal: "Every request emits one JSON line with route, status and duration",
    after: ["HB-201"],
    state: "accepted",
    report: "One line per request, sampled at 10% for health checks.",
    minutes: 1260,
  },
  {
    id: "HB-203",
    owner: "cedar",
    phase: "foundation",
    title: "Move session storage to Postgres",
    goal: "Drop the in-memory session map so replicas can share logins",
    state: "accepted",
    report: "Sessions table live behind the flag; old map removed.",
    minutes: 980,
  },
  {
    id: "HB-210",
    owner: "atlas",
    phase: "limits",
    title: "Per-key rate limiting on the public API",
    goal: "Reject bursts above the plan limit with 429 and a Retry-After header",
    after: ["HB-201"],
    state: "working",
    report:
      "Token bucket works for a single node. Wiring the shared counter now; 14 of 19 tests pass.",
    minutes: 4,
  },
  {
    id: "HB-211",
    owner: "birch",
    phase: "limits",
    title: "Usage export endpoint for billing",
    goal: "GET /v1/usage returns daily totals per key as CSV or JSON",
    after: ["HB-202"],
    state: "ready",
    report:
      "CSV and JSON both stream. Verified against 400k rows in 1.8s with flat memory.",
    minutes: 22,
  },
  {
    id: "HB-212",
    owner: "cedar",
    phase: "limits",
    title: "Rotate API keys without downtime",
    goal: "Two active keys per account, with an expiry on the old one",
    after: ["HB-203"],
    state: "blocked",
    report:
      "Need a decision on the overlap window before I write the migration. Options are in the thread.",
    minutes: 37,
  },
  {
    id: "HB-213",
    owner: "delta",
    phase: "limits",
    title: "Limits page in account settings",
    goal: "Show current usage against the plan limit, with the reset time",
    after: ["HB-210"],
    state: "assigned",
  },
  {
    id: "HB-220",
    owner: "atlas",
    phase: "webhooks",
    title: "Retry failed webhooks with backoff",
    goal: "Five attempts over an hour, then park the delivery for replay",
  },
  {
    id: "HB-221",
    owner: "delta",
    phase: "webhooks",
    title: "Webhook delivery log",
    goal: "List the last 30 days of deliveries with status and response body",
    after: ["HB-220"],
  },
  {
    id: "HB-222",
    owner: "birch",
    phase: "webhooks",
    title: "Sign webhook payloads",
    goal: "HMAC-SHA256 signature header with key rotation support",
  },
];

/** Processes that only exist, so the running agents have live PIDs of their own. */
const implementer = spawn("sleep", ["3600"], { stdio: "ignore" });
const reviewer = spawn("sleep", ["3600"], { stdio: "ignore" });

/** A flat, invented page drawing, so evidence cards show something plausible. */
const mockPage = (accent: string, rows: number, wide: boolean) => `
<body style="margin:0;font:14px system-ui;background:#fff;color:#222">
<div style="height:52px;border-bottom:1px solid #ddd;display:flex;align-items:center;padding:0 20px;gap:18px"><b>Harbor</b><span>Keys</span><span>Usage</span><span>Settings</span></div>
<div style="padding:24px;max-width:${wide ? 900 : 340}px;margin:auto"><h2 style="margin:0 0 6px">Plan limits</h2><p style="color:#666;margin:0 0 20px">Resets at 00:00 UTC</p>
${Array.from({ length: rows }, (_, i) => `<div style="padding:14px 0;border-top:1px solid #eee"><div style="display:flex;justify-content:space-between"><span>key_live_${"abcdef"[i % 6]}${i}42</span><b>${[82, 41, 97, 12, 63, 28][i % 6]}%</b></div><div style="height:8px;background:#eee;margin-top:8px"><div style="height:8px;width:${[82, 41, 97, 12, 63, 28][i % 6]}%;background:${accent}"></div></div></div>`).join("")}
</div></body>`;

/** Writes the project; returns what keeps the supervisor and watcher current. */
/** Lasting cost: Claude reports it, Codex does not. */
const demoCost = (
  harness: string,
  model: string,
  runs: number,
  microUsd: number,
) => {
  const reported = harness === "claude" ? runs : 0;
  const counted = { runs, reported, partial: 0, microUsd };
  return {
    ...counted,
    models: [{ harness, model, source: "observed", ...counted }],
  };
};
const demoCosts = {
  since: ago(9 * 24 * 60),
  lanes: {
    atlas: demoCost("claude", "sonnet", 31, 18_420_000),
    cedar: demoCost("claude", "sonnet", 22, 11_760_000),
    birch: demoCost("codex", "gpt-5-codex", 27, 0),
    captain: demoCost("codex", "gpt-5-codex", 44, 0),
  },
};

async function build(browser: Browser) {
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Demo");
  git("config", "user.email", "demo@example.invalid");
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\ntools/\n");
  json(join(root, "crewplane.json"), {
    version: 1,
    coordinator: "captain",
    reviewers: ["inspector"],
    tasksPath: "tasks",
  });
  mkdirSync(join(root, "tasks"));
  for (const card of cards)
    writeFileSync(
      join(root, `tasks/${card.id}.md`),
      [
        `# ${card.id}: ${card.title}`,
        `Owner: ${card.owner}.`,
        "Status: todo",
        `Phase: ${card.phase}`,
        `Goal: ${card.goal}.`,
        ...(card.after ? [`Dependencies: ${card.after.join(", ")}`] : []),
        "",
      ].join("\n"),
    );
  git("add", ".");
  git("commit", "-qm", "chore: plan the limits milestone");
  const head = git("rev-parse", "HEAD");
  await coordination(["init"], root);
  const store = discoverProject(root).store;
  const control = controlDirectory(root);
  await ensureControlDirectory(control);
  mkdirSync(join(control, "commands"), { recursive: true, mode: 0o700 });

  // --- board ---------------------------------------------------------------
  const assignments = new Map<string, string>();
  for (const [index, card] of cards.entries()) {
    if (!card.state) continue;
    const dir = join(store, "tasks", card.id);
    const id = randomUUID();
    assignments.set(card.id, id);
    const at = card.minutes ?? 12;
    json(join(dir, "assignment.json"), {
      id,
      task: card.id,
      owner: card.owner,
      baseCommit: head,
      at: ago(at + 95),
      text: "Approved scope",
    });
    json(join(dir, "scope.json"), {
      version: 1,
      task: card.id,
      paths: [`src/${card.phase}/${card.id.toLowerCase()}/**`],
      at: ago(at + 97),
      by: "captain",
    });
    json(join(dir, "metadata.json"), {
      version: 1,
      priority: index % 3 ? "normal" : "high",
      dependsOn: (card.after ?? []).map((taskId) => ({
        taskId,
        require: "accepted",
      })),
      enqueuedAt: ago(at + 95),
    });
    if (card.state === "assigned") continue;
    json(join(dir, "claim.json"), {
      agent: card.owner,
      task: card.id,
      worktree: join(parent, "worktrees", card.owner),
      branch: `agent/${card.owner}/${card.id.toLowerCase()}`,
      at: ago(at + 90),
    });
    const done = card.state === "accepted" || card.state === "ready";
    json(join(dir, "status.json"), {
      agent: card.owner,
      task: card.id,
      state: card.state === "accepted" ? "ready" : card.state,
      commit: done ? head : null,
      at: ago(at),
      text: card.report,
    });
    if (card.state === "accepted")
      json(join(dir, "accepted.json"), {
        agent: "captain",
        task: card.id,
        commit: head,
        sourceCommit: head,
        strategy: "ff",
        integrationBase: head,
        at: ago(at - 25),
        text: "Reviewed and fast-forwarded into main.",
      });
  }
  const say = (
    from: string,
    to: string,
    kind: string,
    task: string | null,
    minutes: number,
    text: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    json(join(store, "messages", `${id}.json`), {
      schemaVersion: 1,
      id,
      at: ago(minutes),
      from,
      to,
      kind,
      task,
      replyTo: null,
      text,
      ...(task && kind !== "update" && kind !== "handoff"
        ? { assignmentId: assignments.get(task) }
        : {}),
      ...extra,
    });
    return id;
  };
  say("atlas", "captain", "handoff", "HB-201", 1500, cards[0]?.report ?? "");
  say("birch", "captain", "handoff", "HB-202", 1260, cards[1]?.report ?? "");
  say("cedar", "captain", "handoff", "HB-203", 980, cards[2]?.report ?? "");
  const shape = say(
    "delta",
    "atlas",
    "question",
    "HB-213",
    88,
    "What does the limits endpoint return when a key has no plan? I want the empty state to match.",
  );
  say(
    "atlas",
    "delta",
    "answer",
    "HB-213",
    81,
    "It returns limit: null and used: 0. Treat null as unlimited and hide the bar.",
    { replyTo: shape },
  );
  say(
    "cedar",
    "captain",
    "question",
    "HB-212",
    37,
    "How long should the old key keep working after a rotation?\n\nA) 24 hours: simple, but weekend deploys could miss it.\nB) 7 days: safer for customers, one extra index on api_keys.\n\nI recommend B.",
  );
  say("birch", "captain", "handoff", "HB-211", 22, cards[4]?.report ?? "");
  say(
    "captain",
    "inspector",
    "request",
    "HB-211",
    19,
    "Please review the usage export. Check the CSV quoting and that a cancelled download releases the cursor.",
    { reviewCommit: head },
  );
  say(
    "atlas",
    "birch",
    "question",
    "HB-210",
    11,
    "Does the usage export read the same counter table I am about to change? I plan to add a node_id column.",
  );
  say("atlas", "captain", "update", "HB-210", 4, cards[3]?.report ?? "");

  // --- configuration and supervisor state ----------------------------------
  const binary = join(root, "tools", "agent-harness");
  mkdirSync(join(root, "tools"));
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);
  const lane = (harness: string, extra: object = {}) => ({
    enabled: true,
    harness,
    ...extra,
  });
  const claude = {
    model: "sonnet",
    claudePermissionMode: "acceptEdits",
    claudeMcp: "strict",
    claudeSettingSources: ["project"],
  };
  const config = {
    version: 1,
    root,
    binary,
    binaries: { claude: binary, opencode: binary },
    allowedTasks: cards.map((card) => card.id),
    maxParallel: 3,
    intervalSeconds: 60,
    maxRunMinutes: 45,
    maxRunsPerHour: 8,
    confirmedStoppedAt: ago(2000),
    lanes: {
      captain: lane("codex"),
      atlas: lane("claude", {
        ...claude,
        maxCostUsdPerRun: 4,
      }),
      birch: lane("codex"),
      cedar: lane("claude", {
        ...claude,
        maxRunsPerHour: 6,
      }),
      delta: lane("opencode", { model: "local/coder" }),
      inspector: lane("codex"),
    },
  };
  validateConfig(config as unknown as Config, { checkBinary: false });
  json(join(control, "config.json"), config);
  const traces = await createTraceStore(join(store, "operational-traces"));
  const crew = [
    ["atlas", "HB-210", "claude"],
    ["birch", "HB-211", "codex"],
    ["cedar", "HB-212", "claude"],
    ["inspector", "HB-211", "codex"],
    ["captain", null, "codex"],
  ] as const;
  const latest = new Map<string, string>();
  let serial = 0;
  const trace = async (
    [name, task, harness]: (typeof crew)[number],
    minutes: number,
    ending: "running" | "finished" | "failed",
  ) => {
    const at = now - Math.round(minutes * minute);
    const runId = `${at}-00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
    latest.set(name, runId);
    const writer = await traces.begin({ runId, lane: name, task, harness });
    const script: Array<[string, object]> = [
      ["started", {}],
      ["session", { model: harness === "codex" ? "gpt-codex" : "sonnet" }],
      ["tool-start", { tool: "read", status: "running" }],
      ["tool-finish", { tool: "read", status: "succeeded", durationMs: 42 }],
      ["assistant", {}],
      ["tool-start", { tool: "edit", status: "running" }],
      ["tool-finish", { tool: "edit", status: "succeeded", durationMs: 118 }],
      ["tool-start", { tool: "bash", status: "running" }],
      [
        "tool-finish",
        {
          tool: "bash",
          status: ending === "failed" ? "failed" : "succeeded",
          durationMs: 18400,
        },
      ],
      ["usage", { inputTokens: 48210, outputTokens: 3120 }],
    ];
    if (ending === "failed") script.push(["error", { status: "failed" }]);
    if (ending === "finished")
      script.push(["finished", { status: "finished" }]);
    for (const [kind, extra] of script)
      await writer.emit({ kind, ...extra } as Parameters<
        typeof writer.emit
      >[0]);
    const base = join(store, "operational-traces", runId);
    const meta = JSON.parse(readFileSync(`${base}.meta.json`, "utf8"));
    meta.startedAt = new Date(at).toISOString();
    if (ending !== "running") {
      meta.status = ending;
      meta.outcome = ending;
    }
    json(`${base}.meta.json`, meta);
  };
  for (const [index, minutes] of [
    1790, 1500, 1410, 1330, 1260, 1190, 1130, 1010, 980, 930, 860, 790, 640,
    560, 520, 430, 390, 330, 300, 250, 215, 190, 160, 140, 118, 96, 74, 55,
  ].entries())
    await trace(
      crew[(index * 2) % crew.length] ?? crew[0],
      minutes,
      index % 11 === 6 ? "failed" : "finished",
    );
  await trace(crew[2], 52, "finished");
  await trace(crew[1], 44, "finished");
  await trace(crew[4], 20, "finished");
  await trace(crew[3], 9, "running");
  await trace(crew[0], 6, "running");
  const record = (name: string, task: string | null, extra: object) => ({
    key: `${name}:${task ?? "coordination"}`,
    lane: name,
    task,
    cwd: join(parent, "worktrees", name),
    status: "idle",
    reason: "Run finished",
    seen: [],
    runs: [],
    noProgress: 0,
    inputTokensKnown: true,
    outputTokensKnown: true,
    sessionId: randomUUID(),
    runId: latest.get(name),
    ...extra,
  });
  const times = (...minutes: number[]) => minutes.map((m) => now - m * minute);
  const entry = (
    seq: number,
    minutes: number,
    action: string,
    scope: string,
    target: string | null,
    outcome = "applied",
    code = "APPLIED",
    issuer = "cli",
  ) => ({
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    seq,
    action,
    scope,
    target,
    outcome,
    code,
    at: ago(minutes),
    issuer,
  });
  json(join(control, "state.json"), {
    version: 2,
    running: true,
    checkedAt: ago(0),
    pid: process.pid,
    generation: "demo",
    draining: false,
    held: [],
    commands: [],
    notices: {},
    laneRev: { atlas: 4, birch: 2, cedar: 3, delta: 1 },
    scheduling: loadedScheduling(config as unknown as Config),
    controlSeq: 7,
    costs: demoCosts,
    controlLog: [
      entry(1, 1510, "resume", "instance", null, "applied", "RELEASED"),
      entry(2, 1020, "nudge", "lane", "cedar", "applied", "NOTICE_QUEUED"),
      entry(3, 640, "pause", "lane", "birch", "applied", "HELD"),
      entry(4, 610, "resume", "lane", "birch", "applied", "RELEASED"),
      entry(5, 233, "retry", "lane", "atlas", "applied", "RETRY", "dashboard"),
      entry(
        6,
        95,
        "retry",
        "lane",
        "atlas",
        "stale",
        "STALE_REVISION",
        "dashboard",
      ),
      entry(
        7,
        41,
        "nudge",
        "task",
        "HB-210",
        "applied",
        "NOTICE_QUEUED",
        "dashboard",
      ),
    ],
    records: {
      "captain:coordination": record("captain", null, {
        harness: "codex",
        runs: times(20, 55),
        startedAt: ago(20),
        finishedAt: ago(18),
        inputTokens: 61200,
        outputTokens: 4100,
        observedModel: "gpt-codex",
        exitCode: 0,
      }),
      "atlas:HB-210": record("atlas", "HB-210", {
        harness: "claude",
        status: "running",
        reason: "Working on HB-210",
        pid: implementer.pid,
        runs: times(6, 31, 52),
        startedAt: ago(6),
        inputTokens: 412800,
        outputTokens: 28400,
        costKnown: true,
        reportedCostUsd: 2.84,
        observedModel: "sonnet",
      }),
      "birch:HB-211": record("birch", "HB-211", {
        harness: "codex",
        runs: times(44),
        startedAt: ago(44),
        finishedAt: ago(22),
        inputTokens: 288100,
        outputTokens: 19700,
        observedModel: "gpt-codex",
        finalState: "ready",
        exitCode: 0,
      }),
      "cedar:HB-212": record("cedar", "HB-212", {
        harness: "claude",
        status: "paused",
        pauseKind: "decision",
        pauseId: randomUUID(),
        reason: "Waiting for an operator decision",
        summary:
          "How long should the old key keep working after a rotation?\n\nA) 24 hours: simple, but weekend deploys could miss it.\nB) 7 days: safer for customers, one extra index on api_keys.\n\nI recommend B.",
        runs: times(52),
        startedAt: ago(52),
        finishedAt: ago(37),
        inputTokens: 173500,
        outputTokens: 11900,
        costKnown: true,
        reportedCostUsd: 1.12,
        observedModel: "sonnet",
        finalState: "needs_operator",
        exitCode: 0,
      }),
      "inspector:HB-211": record("inspector", "HB-211", {
        harness: "codex",
        status: "running",
        reason: "Reviewing HB-211",
        pid: reviewer.pid,
        runs: times(9),
        startedAt: ago(9),
        inputTokens: 58400,
        outputTokens: 2300,
        observedModel: "gpt-codex",
      }),
    },
  });
  json(join(store, "monitor/latest.json"), {
    running: true,
    checkedAt: ago(0),
    intervalSeconds: 60,
    alerts: [],
  });
  json(join(control, "watchdog/latest.json"), {
    checkedAt: now,
    nextCheck: now + 3 * minute,
    observations: [],
    codes: [],
    availableSignals: ["queue", "oldest steering", "capacity", "operations"],
  });

  // --- evidence ------------------------------------------------------------
  const evidence = await createEvidenceStore(join(store, "evidence"));
  for (const [task, shots] of [
    [
      "HB-211",
      [
        ["initial", 1280, 800, "#2f6f4f", 5],
        ["responsive", 390, 844, "#2f6f4f", 6],
        ["interaction", 1280, 800, "#8a5a00", 3],
      ],
    ],
    [
      "HB-203",
      [
        ["initial", 1280, 800, "#34506b", 4],
        ["finding", 390, 844, "#a33a2a", 6],
      ],
    ],
  ] as const) {
    const run = await evidence.createRun({
      task,
      lane: "inspector",
      testedCommit: head,
    });
    for (const [step, [scenario, width, height, accent, rows]] of [
      ...shots.entries(),
    ]) {
      const page = await browser.newPage({ viewport: { width, height } });
      await page.setContent(mockPage(accent, rows, width > 500));
      const bytes = await page.screenshot({ type: "png" });
      await page.close();
      await evidence.append(
        run.runId,
        {
          route: "dashboard",
          scenario,
          step,
          browser: "chromium",
          viewport: { width, height },
          mime: "image/png",
          outcome: scenario === "finding" ? "finding" : "captured",
          findingIds:
            scenario === "finding" ? [`finding_${"a".repeat(32)}`] : [],
          recheckOf: null,
        },
        bytes,
      );
    }
  }
  return () => {
    for (const path of [
      join(control, "state.json"),
      join(store, "monitor/latest.json"),
    ]) {
      const value = JSON.parse(readFileSync(path, "utf8"));
      json(path, { ...value, checkedAt: new Date().toISOString() });
    }
  };
}

/** [file name, route, options]. The same list photographs every version. */
const wide = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };
const shotList: Array<
  [
    string,
    string,
    {
      size?: typeof wide;
      dark?: boolean;
      full?: boolean;
      /** A theme other than the default. */
      palette?: string;
      /** Opens Preferences over the view. */
      preferences?: boolean;
    },
  ]
> = [
  ["overview", "#/overview", {}],
  ["overview-dark", "#/overview", { dark: true }],
  ["tasks", "#/tasks", {}],
  ["tasks-list", "#/tasks?layout=list", {}],
  ["task-detail", "#/tasks?task=HB-210", {}],
  ["task-detail-dark", "#/tasks?task=HB-210", { dark: true }],
  ["agents", "#/agents", {}],
  ["agent-detail", "#/agents?agent=atlas", {}],
  ["agents-dark", "#/agents", { dark: true }],
  ["messages", "#/messages?filter=open", {}],
  ["runs", "#/runs", {}],
  ["relationships", "#/relationships", {}],
  ["usage", "#/usage", {}],
  ["evidence", "#/evidence", {}],
  ["audit", "#/audit", {}],
  ["setup", "#/setup", {}],
  ["system", "#/system", {}],
  ["overview-instrument", "#/overview", { dark: true, palette: "instrument" }],
  ["overview-amber", "#/overview", { dark: true, palette: "amber" }],
  ["overview-paper", "#/overview", { palette: "paper" }],
  ["runs-dark", "#/runs", { dark: true }],
  ["preferences-dark", "#/overview", { dark: true, preferences: true }],
  ["mobile-overview", "#/overview", { size: phone }],
  ["mobile-overview-dark", "#/overview", { size: phone, dark: true }],
  ["mobile-tasks", "#/tasks", { size: phone }],
  ["mobile-agents-dark", "#/agents", { size: phone, dark: true }],
];

/** PNG to WebP inside Chromium, so no image library is needed. */
async function toWebp(converter: Page, png: Buffer) {
  const data = await converter.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext("2d")?.drawImage(image, 0, 0);
    return canvas.toDataURL("image/webp", 0.82).split(",")[1] ?? "";
  }, png.toString("base64"));
  return Buffer.from(data, "base64");
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};
async function capture(browser: Browser, url: string, out: string) {
  mkdirSync(out, { recursive: true });
  const only = flag("only")?.split(",");
  const assets = flag("assets");
  const queue = shotList.filter(([name]) => !only || only.includes(name));
  const worker = async () => {
    const converter = await browser.newPage();
    for (let shot = queue.shift(); shot; shot = queue.shift())
      await photograph(converter, shot);
  };
  const photograph = async (
    converter: Page,
    [name, hash, options]: (typeof shotList)[number],
  ) => {
    const size = options.size ?? wide;
    const context = await browser.newContext({
      viewport: size,
      deviceScaleFactor: 2,
      colorScheme: options.dark ? "dark" : "light",
      reducedMotion: "reduce",
      ...(size === phone ? { isMobile: true, hasTouch: true } : {}),
    });
    const page = await context.newPage();
    const palette = options.palette ?? flag("palette");
    if (palette)
      await page.addInitScript(
        (value) => localStorage.setItem("crewplane.palette", value),
        palette,
      );
    if (assets)
      await page.route(/\/[^?]*\.(html|css|js)$|\/$/, async (route) => {
        const path = new URL(route.request().url()).pathname;
        // The server names two files differently from the folder.
        const file =
          { "/": "index.html", "/runs.js": "run-viewer.js" }[path] ??
          path.slice(1);
        await route.fulfill({
          body: readFileSync(join(resolve(assets), file)),
          contentType: types[extname(file)] ?? "text/plain",
        });
      });
    await page.goto(url);
    await page.locator("#loading").waitFor({ state: "hidden" });
    // Reach the view as a person with a pointer does, so that the heading
    // the page focuses draws no keyboard ring.
    const view = /^#\/([a-z]+)/.exec(hash)?.[1];
    if (size === phone) await page.locator("#nav-toggle").click();
    await page.locator(`[data-nav="${view}"]`).click();
    if (hash.includes("?"))
      await page.evaluate((value) => {
        window.location.hash = value;
      }, hash);
    if (options.preferences) await page.locator("#prefs-open").click();
    await page.waitForTimeout(1200);
    const png = await page.screenshot({ fullPage: options.full ?? false });
    const webp = await toWebp(converter, png);
    writeFileSync(join(out, `${name}.webp`), webp);
    console.log(`${name}.webp ${Math.round(webp.length / 1024)} KB`);
    await context.close();
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

const browser = await chromium.launch();
let failed = false;
try {
  const beat = await build(browser);
  setInterval(beat, 20000).unref();
  const token = newSessionToken();
  const controls = randomUUID();
  const server = createDashboard(root, {
    session: { token },
    controls: { token: controls },
  });
  await new Promise<void>((done) =>
    server.listen(Number(flag("port") ?? 0), "127.0.0.1", done),
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#token=${token}&controls=${controls}`;
  const out = flag("shots");
  if (out) await capture(browser, url, resolve(out));
  else {
    console.log(url);
    await new Promise((stop) => {
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  implementer.kill();
  reviewer.kill();
  rmSync(parent, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
