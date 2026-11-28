import assert from "node:assert/strict";
import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
  version: string;
};
const temp = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-binary-")));
const root = join(temp, "project"),
  tools = join(temp, "tools"),
  bin = join(tools, "crewplane"),
  fixture = join(tools, "synthetic-harness");
const children: ChildProcess[] = [];
let nativeLogs = "";
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const build = await Bun.build({
  entrypoints: [resolve("tests/fixtures/harness.ts")],
  compile: { outfile: fixture },
});
assert(build.success);
const env = {
  ...process.env,
  PATH: tools,
  HOME: join(temp, "home"),
  // Control state is private and outside the project; keep it hermetic.
  CREWPLANE_STATE_DIR: join(temp, "state"),
  CREWPLANE_COORD_DIR: "",
  CREWPLANE_EXECUTABLE: bin,
  CREWPLANE_NO_AUTO_UPDATE: "1",
  // Keep dispatch hermetic: never resolve this machine's retained releases.
  CREWPLANE_RELEASES_DIR: join(temp, "releases-hermetic"),
};
// Independently authored expectation of the control directory location.
const controlOf = (project: string) =>
  join(
    temp,
    "state/crewplane/projects",
    createHash("sha256").update(project).digest("hex").slice(0, 24),
  );
const command = (...args: string[]) => {
  const result = spawnSync(bin, ["--project", root, ...args], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, 0, `${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
};
const json = (...args: string[]) => JSON.parse(command(...args));
const until = async (
  check: () => boolean | Promise<boolean>,
  label: string,
) => {
  const deadline = Date.now() + 25000;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw Error(`Timed out: ${label}\n${nativeLogs}`);
    await Bun.sleep(30);
  }
};
const start = (...args: string[]) => {
  const child = spawn(bin, ["--project", root, ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout?.on("data", (b) => (nativeLogs += b.toString()));
  child.stderr?.on("data", (b) => (nativeLogs += b.toString()));
  return child;
};
const state = () => json("status").state;
const board = () => json("task", "list");
const closed = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(
      () => reject(Error(`Child did not stop\n${nativeLogs}`)),
      10000,
    );
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
try {
  mkdirSync(root, { recursive: true });
  mkdirSync(tools, { recursive: true });
  mkdirSync(env.HOME, { recursive: true });
  copyFileSync(resolve("dist/crewplane"), bin);
  const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  symlinkSync(gitPath, join(tools, "git"));
  assert.equal(
    (spawnSync("node", ["--version"], { env }).error as NodeJS.ErrnoException)
      ?.code,
    "ENOENT",
  );
  assert.equal(
    (spawnSync("bun", ["--version"], { env }).error as NodeJS.ErrnoException)
      ?.code,
    "ENOENT",
  );
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  json("init");
  const unknown = spawnSync(bin, ["--project", root, "frobnicate"], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown command/);
  const missingFile = spawnSync(
    bin,
    ["--project", root, "configure", "--file", "no-such-file.json"],
    { env, encoding: "utf8", timeout: 15000 },
  );
  assert.match(missingFile.stderr, /file not found: .*no-such-file\.json/);
  writeFileSync(
    join(root, "crewplane.json"),
    JSON.stringify({
      version: 1,
      coordinator: "captain",
      reviewers: ["inspector"],
      tasksPath: "tickets",
      planPath: "ROADMAP.md",
      statusPath: "PROGRESS.md",
      instructionsPath: "GUIDELINES.md",
    }),
  );
  mkdirSync(join(root, "tickets"));
  for (const [id, owner] of [
    ["CP-101", "builder"],
    ["CP-102", "designer"],
  ])
    writeFileSync(
      join(root, `tickets/${id}.md`),
      `# ${id}\nOwner: ${owner}.\nStatus: todo\nGoal: synthetic isolated task\n`,
    );
  writeFileSync(
    join(root, "GUIDELINES.md"),
    "Synthetic project. Only assigned text files may change.\n",
  );
  git("add", ".");
  git("commit", "-qm", "test: initialize synthetic project");
  const base = git("rev-parse", "HEAD");
  const config = {
    version: 1,
    root,
    binary: fixture,
    allowedTasks: ["CP-101", "CP-102"],
    maxParallel: 3,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: {
      captain: { enabled: false },
      builder: { enabled: true },
      designer: { enabled: true },
      inspector: { enabled: true },
    },
  };
  const configFile = join(temp, "runtime.json");
  writeFileSync(configFile, JSON.stringify(config));
  // Guided setup: generate and install a codex configuration, then diagnose it.
  // Lane names come from policy (captain, inspector) and --implementers; the
  // allowed tasks come only from --tasks (cards on disk are never trusted). The
  // fixture is the codex binary and is never run here.
  const noTasks = spawnSync(
    bin,
    [
      "--project",
      root,
      "setup",
      "--non-interactive",
      "true",
      "--template",
      "codex",
      "--binary",
      fixture,
    ],
    {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
    },
  );
  assert.equal(noTasks.status, 1);
  assert.equal(noTasks.stdout, "");
  assert.match(noTasks.stderr, /requires --tasks/);
  const generated = json(
    "setup",
    "--non-interactive",
    "true",
    "--template",
    "codex",
    "--binary",
    fixture,
    "--tasks",
    "CP-101,CP-102",
    "--implementers",
    "builder,designer",
    "--confirm-stopped",
    "true",
    "--install",
    "true",
  );
  assert.equal(generated.installed, true);
  assert.deepEqual(generated.problems, []);
  assert.deepEqual(generated.config.allowedTasks, ["CP-101", "CP-102"]);
  assert.deepEqual(Object.keys(generated.config.lanes), [
    "captain",
    "builder",
    "designer",
    "inspector",
  ]);
  const setupDoctor = json("doctor");
  assert.equal(setupDoctor.ok, true);
  assert.equal(setupDoctor.config, "valid");
  assert.equal(setupDoctor.runtime, "compiled");
  assert.equal(setupDoctor.defaultBinary.path, fixture);
  const noTerminal = spawnSync(bin, ["--project", root, "setup"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  });
  assert.equal(noTerminal.status, 1);
  assert.equal(noTerminal.stdout, "");
  assert.match(noTerminal.stderr, /needs an interactive terminal/);
  // The hand-written configuration used by the rest of the scenario replaces it.
  json("configure", "--file", configFile);
  const doctor = json("doctor");
  assert.equal(doctor.config, "valid");
  assert.equal(doctor.runtime, "compiled");
  assert.equal(doctor.defaultBinary.ok, true);
  assert.equal(doctor.harnesses[0].binary.ok, true);
  assert.equal(json("status").state, null);
  const agents = (...args: string[]) => json("agents", ...args);
  for (const [id, owner, path] of [
    ["CP-101", "builder", "first.txt"],
    ["CP-102", "designer", "second.txt"],
  ] as const) {
    agents(
      "scope",
      "--agent",
      "captain",
      "--task",
      id,
      "--paths-json",
      JSON.stringify([path]),
    );
    agents(
      "assign",
      "--agent",
      "captain",
      "--task",
      id,
      "--owner",
      owner,
      "--ref",
      base,
      "--text",
      "Synthetic approved scope",
    );
    agents(
      "schedule",
      "--agent",
      "captain",
      "--task",
      id,
      "--priority",
      "normal",
    );
  }
  const q = agents(
    "send",
    "--agent",
    "builder",
    "--to",
    "designer",
    "--kind",
    "question",
    "--task",
    "CP-101",
    "--text",
    "Synthetic question",
  );
  agents(
    "send",
    "--agent",
    "designer",
    "--to",
    "builder",
    "--kind",
    "answer",
    "--reply-to",
    q.id,
    "--task",
    "CP-101",
    "--text",
    "Synthetic answer",
  );
  const supervisor = start("start");
  await until(
    () =>
      board().tasks.every(
        (t: { status?: { state: string } }) => t.status?.state === "ready",
      ),
    "two independent ready submissions",
  );
  await until(
    () =>
      Object.values(state().records).every(
        (r: unknown) => (r as { status: string }).status !== "running",
      ),
    "completion persistence",
  );
  const first = board().tasks.find(
    (t: { task: string }) => t.task === "CP-101",
  );
  const firstSession = Object.values(state().records).find(
    (r: unknown) => (r as { lane: string }).lane === "builder",
  ) as { sessionId: string; cwd: string };
  agents(
    "send",
    "--agent",
    "captain",
    "--to",
    "inspector",
    "--kind",
    "request",
    "--task",
    "CP-101",
    "--commit",
    first.status.commit,
    "--text",
    "Review exact synthetic submission",
  );
  await until(
    () =>
      board().messages.some(
        (m: { from: string; kind: string }) =>
          m.from === "inspector" && m.kind === "answer",
      ),
    "pinned review",
  );
  await until(
    () =>
      Object.values(state().records).every(
        (r: unknown) => (r as { status: string }).status !== "running",
      ),
    "review completion",
  );
  agents(
    "send",
    "--agent",
    "captain",
    "--to",
    "builder",
    "--kind",
    "request",
    "--task",
    "CP-101",
    "--commit",
    first.status.commit,
    "--text",
    "Apply the synthetic correction",
  );
  await until(() => {
    const t = board().tasks.find((t: { task: string }) => t.task === "CP-101");
    return (
      t?.status?.state === "ready" &&
      !!t.status.commit &&
      t.status.commit !== first.status.commit
    );
  }, "author correction");
  await until(
    () =>
      Object.values(state().records).every(
        (r: unknown) => (r as { status: string }).status !== "running",
      ),
    "correction completion",
  );
  const after = Object.values(state().records).find(
    (r: unknown) => (r as { lane: string }).lane === "builder",
  ) as { sessionId: string; cwd: string };
  assert.equal(after.cwd, firstSession.cwd);
  assert.equal(after.sessionId, firstSession.sessionId);
  const tasks = board().tasks;
  const one = tasks.find((t: { task: string }) => t.task === "CP-101"),
    two = tasks.find((t: { task: string }) => t.task === "CP-102");
  git("merge", "--ff-only", one.status.commit);
  agents(
    "accept",
    "--agent",
    "captain",
    "--task",
    "CP-101",
    "--commit",
    one.status.commit,
    "--text",
    "Synthetic integration checked",
  );
  const integrationBase = git("rev-parse", "HEAD");
  git("cherry-pick", two.status.commit);
  agents(
    "accept",
    "--agent",
    "captain",
    "--task",
    "CP-102",
    "--commit",
    "HEAD",
    "--strategy",
    "rebase",
    "--integration-base",
    integrationBase,
    "--text",
    "Synthetic linear integration checked",
  );
  assert.equal(
    board().tasks.filter((t: { accepted: unknown }) => t.accepted).length,
    2,
  );
  assert.equal(git("log", "--merges", "--format=%H"), "");
  assert.equal(
    readFileSync(join(root, "first.txt"), "utf8"),
    "first corrected\n",
  );
  assert.equal(
    readFileSync(join(root, "second.txt"), "utf8"),
    "second complete\n",
  );
  json("stop");
  await closed(supervisor);
  assert.equal(json("status").desired.desiredRunning, false);
  const runInput = join(temp, "evidence-run.json"),
    captureInput = join(temp, "evidence-capture.json"),
    pngPath = join(temp, "synthetic.png");
  writeFileSync(
    runInput,
    JSON.stringify({
      task: "CP-101",
      lane: "vision",
      testedCommit: one.status.commit,
    }),
  );
  const evidenceRun = json("evidence", "create", "--input", runInput);
  writeFileSync(
    captureInput,
    JSON.stringify({
      route: "dashboard",
      scenario: "initial",
      step: 0,
      browser: "chromium",
      viewport: { width: 390, height: 844 },
      mime: "image/png",
      outcome: "captured",
      findingIds: [],
      recheckOf: null,
    }),
  );
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5ioAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(pngPath, png);
  const artifact = json(
    "evidence",
    "append",
    "--run",
    evidenceRun.runId,
    "--input",
    captureInput,
    "--file",
    pngPath,
  );
  assert.equal(
    json("evidence", "manifest", "--run", evidenceRun.runId).artifacts[0]
      .artifactId,
    artifact.artifactId,
  );
  // Embedded dashboard survives source-free execution; Host and Origin remain restricted.
  const port = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
  const dashboard = start("dashboard", "--port", String(port));
  await until(
    async () => nativeLogs.includes(`http://127.0.0.1:${port}/#token=`),
    "dashboard session URL",
  );
  const token =
    new RegExp(`http://127.0.0.1:${port}/#token=([A-Za-z0-9_-]+)`).exec(
      nativeLogs,
    )?.[1] ?? "";
  assert.equal(token.length, 43);
  const dget = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { "x-crewplane-session": token, ...headers },
      redirect: "manual",
    });
  await until(async () => {
    try {
      return (await dget("/api/snapshot")).ok;
    } catch {
      return false;
    }
  }, "embedded dashboard");
  // Data routes need the per-launch session header; the page itself is public.
  assert.equal(
    (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).status,
    401,
  );
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  const html = await (await dget("/")).text();
  assert(html.includes("Crewplane"));
  // The entry is an ES module; the compiled executable must serve its whole
  // import graph (nested app/ modules included) with no access to source.
  const served = new Map<string, string>();
  const queue = ["/dashboard.js"];
  while (queue.length) {
    const path = queue.pop() as string;
    if (served.has(path)) continue;
    const response = await dget(path);
    assert.equal(response.status, 200, path);
    assert.match(
      response.headers.get("content-type") ?? "",
      /^text\/javascript/,
      path,
    );
    const code = await response.text();
    served.set(path, code);
    for (const match of code.matchAll(/\bfrom\s*"(\.[^"]+)"/g))
      queue.push(new URL(match[1] ?? "", `http://x${path}`).pathname);
  }
  assert(served.size > 20, `module graph served: ${served.size}`);
  assert([...served.values()].some((code) => code.includes("fetch")));
  assert.equal(
    (await fetch(`http://127.0.0.1:${port}/app/nope.js`)).status,
    404,
  );
  const snap = (await (await dget("/api/snapshot")).json()) as {
    headless: { state: string };
    tasks: unknown[];
  };
  assert.equal(snap.headless.state, "stopped");
  assert.equal(snap.tasks.length, 2);
  assert.equal(
    (await dget("/api/snapshot", { Origin: "https://example.invalid" })).status,
    403,
  );
  const runs = await (await dget("/api/runs")).json();
  assert(JSON.stringify(runs).includes("builder"));
  const image = await dget(`/api/evidence/artifacts/${artifact.artifactId}`);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal(
    image.headers.get("content-security-policy"),
    "default-src 'none'; sandbox",
  );
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    image.headers.get("cross-origin-resource-policy"),
    "same-origin",
  );
  assert.equal(
    image.headers.get("content-disposition"),
    `inline; filename="${artifact.artifactId}.png"`,
  );
  assert.equal(image.headers.get("content-length"), String(png.length));
  assert.equal((await dget("/api/evidence/artifacts/not-an-id")).status, 404);
  // The gallery shows artifacts from blob: URLs; the page policy admits blob:
  // for images and media only, and the artifact answer keeps its own sandbox.
  const pagePolicy = (await dget("/")).headers.get("content-security-policy");
  assert.equal(
    pagePolicy,
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  );
  for (const directive of pagePolicy?.split("; ") ?? [])
    assert.equal(
      directive.includes("blob:"),
      directive.startsWith("img-src") || directive.startsWith("media-src"),
      directive,
    );
  assert.equal(
    (
      await fetch(
        `http://127.0.0.1:${port}/api/evidence/artifacts/${artifact.artifactId}`,
      )
    ).status,
    401,
  );
  // Read-only phase-2 routes: session-gated, bounded and answered by the
  // compiled executable with no access to source.
  for (const path of [
    "/api/config",
    "/api/control-log",
    "/api/usage",
    "/api/evidence/artifacts",
    "/api/evidence/count",
    "/api/control-log?before=5",
    "/api/events",
    "/api/messages",
  ])
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}${path}`)).status,
      401,
      path,
    );
  // Message paging: bounded, newest first, strict parameters, GET only.
  const page = (await (await dget("/api/messages?limit=2")).json()) as {
    messages: Array<{ id: string; at: string; text: string }>;
    nextCursor: string | null;
    hasMore: boolean;
    total: number;
  };
  assert(page.total >= 3, `messages on the board: ${page.total}`);
  assert.equal(page.messages.length, 2);
  assert(page.messages[0] && page.messages[1]);
  assert(page.messages[0].at >= page.messages[1].at);
  assert.equal(page.hasMore, true);
  assert.equal(typeof page.nextCursor, "string");
  const older = (await (
    await dget(`/api/messages?limit=100&before=${page.nextCursor}`)
  ).json()) as { messages: Array<{ id: string }>; total: number };
  assert(older.messages.length >= 1);
  assert(!older.messages.some((m) => m.id === page.messages[0]?.id));
  assert.equal(older.total, page.total);
  const threadReply = await dget(`/api/messages?thread=${page.messages[0].id}`);
  assert.equal(threadReply.status, 200);
  assert.equal((await dget("/api/messages?limit=101")).status, 400);
  assert.equal((await dget("/api/messages?before=%3Cscript%3E")).status, 400);
  assert.equal(
    (
      await dget(
        `/api/messages?thread=${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(`http://127.0.0.1:${port}/api/messages`, {
        method: "POST",
        headers: { "x-crewplane-session": token },
      })
    ).status,
    405,
  );
  assert.equal(
    (await dget("/api/messages", { Origin: "https://example.invalid" })).status,
    403,
  );
  const effective = (await (await dget("/api/config")).json()) as {
    version: number;
    lanes: unknown[];
    binariesExecuted: boolean;
  };
  assert.equal(effective.version, 1);
  assert(Array.isArray(effective.lanes));
  assert.equal(effective.binariesExecuted, false);
  const controlLog = (await (
    await dget("/api/control-log?limit=5")
  ).json()) as {
    version: number;
    entries: unknown[];
  };
  assert.equal(controlLog.version, 1);
  assert(Array.isArray(controlLog.entries));
  assert.equal((await dget("/api/control-log?limit=999")).status, 400);
  for (const query of [
    "before=-1",
    "before=x",
    "before=1&after=2",
    "before=1&before=2",
  ])
    assert.equal((await dget(`/api/control-log?${query}`)).status, 400, query);
  // History paging: the state keeps 101..300, the history file 1..300, and the
  // compiled executable merges them (a state that was there is put back).
  {
    const control = controlOf(root);
    const statePath = join(control, "state.json");
    const saved = existsSync(statePath) ? readFileSync(statePath) : null;
    const logged = (seq: number) => ({
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      seq,
      action: "pause",
      scope: "lane",
      target: "builder",
      outcome: "applied",
      code: "HELD",
      at: "2026-11-08T12:00:00.000Z",
      issuer: "cli",
    });
    const span = (a: number, b: number) =>
      Array.from({ length: b - a + 1 }, (_, i) => a + i);
    try {
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 2,
          running: false,
          controlSeq: 300,
          controlLog: span(101, 300).map(logged),
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(control, "control-history.jsonl"),
        span(1, 300)
          .map((n) => `${JSON.stringify(logged(n))}\n`)
          .join(""),
        { mode: 0o600 },
      );
      const older = (await (
        await dget("/api/control-log?before=101&limit=5")
      ).json()) as {
        entries: Array<{ seq: number }>;
        retainedFrom: number;
        retained: number;
        hasOlder: boolean;
        nextBefore: number;
        history: { readable: boolean; retentionMin: number };
      };
      assert.deepEqual(
        older.entries.map((entry) => entry.seq),
        [96, 97, 98, 99, 100],
      );
      assert.equal(older.retainedFrom, 1);
      assert.equal(older.retained, 300);
      assert.equal(older.hasOlder, true);
      assert.equal(older.nextBefore, 96);
      assert.deepEqual(older.history, {
        readable: true,
        unknown: false,
        failures: null,
        skipped: null,
        retentionMin: 2000,
      });
      const newer = (await (
        await dget("/api/control-log?after=98&limit=5")
      ).json()) as { entries: Array<{ seq: number }>; hasMore: boolean };
      assert.deepEqual(
        newer.entries.map((entry) => entry.seq),
        [99, 100, 101, 102, 103],
      );
      assert.equal(newer.hasMore, true);
    } finally {
      rmSync(join(control, "control-history.jsonl"), { force: true });
      if (saved) writeFileSync(statePath, saved, { mode: 0o600 });
      else rmSync(statePath, { force: true });
    }
  }
  const usage = (await (await dget("/api/usage")).json()) as {
    window: { bucketStarts: string[] };
    coverage: { ledger: { connected: boolean } };
  };
  assert.equal(usage.window.bucketStarts.length, 24);
  assert.equal(usage.coverage.ledger.connected, false);
  const gallery = (await (await dget("/api/evidence/artifacts")).json()) as {
    artifacts: Array<{
      id: string;
      sha256: string;
      mime: string;
      size: number;
      task: string;
      url: string;
    }>;
  };
  assert(gallery.artifacts.some((item) => item.id === artifact.artifactId));
  const listed = gallery.artifacts.find(
    (item) => item.id === artifact.artifactId,
  ) as {
    mime: string;
    size: number;
    sha256: string;
    task: string;
    url: string;
  };
  assert.equal(listed.mime, "image/png");
  assert.equal(listed.size, png.length);
  assert.equal(listed.task, "CP-101");
  assert.match(listed.sha256, /^[a-f0-9]{64}$/);
  assert.equal(listed.url, `/api/evidence/artifacts/${artifact.artifactId}`);
  // Filtered by task and run, and a bad filter is refused (the gallery's paths).
  const filtered = (await (
    await dget(
      `/api/evidence/artifacts?task=CP-101&run=${evidenceRun.runId}&limit=5`,
    )
  ).json()) as { artifacts: unknown[] };
  assert.equal(filtered.artifacts.length, 1);
  // Exact evidence count, same filters as the gallery; bad filters are refused.
  assert.deepEqual(await (await dget("/api/evidence/count")).json(), {
    count: 1,
    capped: false,
  });
  assert.deepEqual(
    await (
      await dget(`/api/evidence/count?task=CP-101&run=${evidenceRun.runId}`)
    ).json(),
    { count: 1, capped: false },
  );
  assert.deepEqual(
    await (await dget("/api/evidence/count?task=CP-999")).json(),
    {
      count: 0,
      capped: false,
    },
  );
  for (const query of ["?limit=1", "?run=nope", "?task=nope%20id", "?x=1"])
    assert.equal(
      (await dget(`/api/evidence/count${query}`)).status,
      400,
      query,
    );
  assert.equal(
    (await dget("/api/evidence/artifacts?task=nope%20id")).status,
    400,
  );
  assert.equal(
    (await dget(`/api/evidence/artifacts?cursor=${evidenceRun.runId}`)).status,
    400,
  );
  // Every new view module is served by the executable.
  for (const module of [
    "setup",
    "usage",
    "evidence",
    "audit",
    "evidence-core",
    "audit-core",
    "usage-core",
    "config-core",
    "format",
    "resource",
  ])
    assert(served.has(`/app/${module}.js`), `module served: ${module}`);
  const abort = new AbortController();
  const live = await fetch(`http://127.0.0.1:${port}/api/events`, {
    headers: { "x-crewplane-session": token },
    signal: abort.signal,
  });
  assert.equal(live.status, 200);
  assert.match(live.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = (live.body as ReadableStream<Uint8Array>).getReader();
  let streamed = "";
  while (!streamed.includes("event: snapshot\ndata: ")) {
    const chunk = await reader.read();
    assert(!chunk.done, "event stream ended before a snapshot");
    streamed += new TextDecoder().decode(chunk.value);
  }
  assert(streamed.startsWith("retry: "));
  // SIGTERM with the event stream still open must end the process.
  dashboard.kill("SIGTERM");
  await closed(dashboard);
  abort.abort();
  // Operator controls through the compiled executable: opt-in, token and
  // Origin guarded, queued (never applied synchronously) in the private
  // control directory, and replay-safe.
  {
    const logsBefore = nativeLogs.length;
    const controlPort = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const a = s.address();
        s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
      });
    });
    const controlled = start(
      "dashboard",
      "--port",
      String(controlPort),
      "--controls",
      "true",
    );
    await until(
      async () => nativeLogs.slice(logsBefore).includes("Controls URL"),
      "controls dashboard URL",
    );
    const fresh = nativeLogs.slice(logsBefore);
    const match = new RegExp(
      `http://127.0.0.1:${controlPort}/#token=([A-Za-z0-9_-]+)&controls=([A-Za-z0-9_-]+)`,
    ).exec(fresh);
    assert(match, "controls URL printed");
    const [, readToken = "", controlsToken = ""] = match;
    assert.notEqual(readToken, controlsToken);
    const origin = `http://127.0.0.1:${controlPort}`;
    const capability = (await (
      await fetch(`${origin}/api/controls`, {
        headers: { "x-crewplane-session": readToken },
      })
    ).json()) as { enabled: boolean; verbs: string[] };
    assert.equal(capability.enabled, true);
    assert(capability.verbs.includes("resolve"));
    assert(!JSON.stringify(capability).includes(controlsToken));
    const post = (
      body: unknown,
      token = controlsToken,
      session: string | null = readToken,
    ) =>
      fetch(`${origin}/api/control`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "x-crewplane-token": token,
          ...(session ? { "x-crewplane-session": session } : {}),
        },
        body: JSON.stringify(body),
      });
    assert.equal(
      (await post({ action: "pause", lane: "builder" }, readToken)).status,
      403,
    );
    // The read session is required as well as the controls token.
    assert.equal(
      (await post({ action: "pause", lane: "builder" }, controlsToken, null))
        .status,
      403,
    );
    // cancel --all stays CLI-only.
    assert.equal((await post({ action: "cancel", all: true })).status, 400);
    assert.equal(
      (
        await post({
          action: "resume",
          lane: "builder",
          requestId: randomUUID(),
        })
      ).status,
      400,
    );
    const requestId = randomUUID();
    const queued = (await (
      await post({ action: "nudge", lane: "builder", text: "hi", requestId })
    ).json()) as { id: string; status: string; outcome: unknown };
    assert.equal(queued.id, requestId);
    assert.equal(queued.status, "queued");
    assert.equal(queued.outcome, null);
    const again = (await (
      await post({ action: "nudge", lane: "builder", text: "hi", requestId })
    ).json()) as { replay?: boolean };
    assert.equal(again.replay, true);
    const commandsDirectory = join(controlOf(root), "commands");
    const file = join(commandsDirectory, `${requestId}.json`);
    const command_ = JSON.parse(readFileSync(file, "utf8")) as {
      action: string;
      issuer: string;
    };
    assert.equal(command_.action, "nudge");
    assert.equal(command_.issuer, "dashboard");
    // The fixture has no supervisor: leave nothing for a later start to find.
    rmSync(file);
    controlled.kill("SIGTERM");
    await closed(controlled);
  }
  command("watchdog", "once");
  assert.equal(JSON.parse(command("watchdog", "status")).recovery, "none");
  // Simulate a dead supervisor's persisted running-without-child state and lease.
  const directory = controlOf(root);
  assert(!existsSync(join(root, ".crewplane-state/supervisor")));
  assert.equal(statSync(directory).mode & 0o077, 0);
  const old = state();
  old.running = true;
  old.records.interrupted = {
    ...(Object.values(old.records)[0] as object),
    key: "interrupted",
    lane: "builder",
    task: "CP-101",
    cwd: firstSession.cwd,
    status: "running",
    pid: undefined,
  };
  writeFileSync(join(directory, "state.json"), JSON.stringify(old));
  const dead = spawnSync(bin, ["--version"], { env });
  assert.equal(dead.status, 0);
  writeFileSync(
    join(directory, "watcher.lock"),
    JSON.stringify({ pid: dead.pid, token: "synthetic-dead-owner" }),
  );
  const recovered = start("start");
  await until(
    () => state().running && state().records.interrupted?.status === "paused",
    "crash recovery fails closed",
  );
  assert.equal(state().records.interrupted.pauseKind, "failure");
  json("stop");
  await closed(recovered);
  assert.equal(json("status").desired.desiredRunning, false);
  assert(!existsSync(join(directory, "watcher.lock")));

  // Self-update acceptance: only a compiled binary replaces itself, and only
  // after the published checksum and executable header are verified.
  const updateDirectory = join(temp, "update");
  mkdirSync(updateDirectory, { recursive: true });
  const updateBin = join(updateDirectory, "crewplane");
  copyFileSync(bin, updateBin);
  const releaseEntry = join(temp, "release-version.ts");
  writeFileSync(releaseEntry, 'console.log("9.9.9");\n');
  const releasePayload = join(temp, "release-payload");
  const releaseBuild = await Bun.build({
    entrypoints: [releaseEntry],
    compile: { outfile: releasePayload },
  });
  assert(releaseBuild.success);
  const releaseBytes = readFileSync(releasePayload);
  const releaseOs = process.platform === "darwin" ? "macos" : "linux",
    releaseArch = process.arch === "x64" ? "x86_64" : "arm64",
    releaseAsset = `crewplane-v9.9.9-${releaseOs}-${releaseArch}`,
    releaseHash = createHash("sha256").update(releaseBytes).digest("hex");
  let releaseSignature: string | null = null;
  const releaseServer = createHttpServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/latest") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ tag_name: "v9.9.9" }));
      return;
    }
    if (url === `/download/v9.9.9/${releaseAsset}`) {
      response.writeHead(200);
      response.end(releaseBytes);
      return;
    }
    if (url === `/download/v9.9.9/${releaseAsset}.sig` && releaseSignature) {
      response.writeHead(200);
      response.end(releaseSignature);
      return;
    }
    if (url === `/download/v9.9.9/${releaseAsset}.sha256`) {
      response.writeHead(200);
      response.end(`${releaseHash}  ${releaseAsset}\n`);
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  try {
    await new Promise<void>((done) =>
      releaseServer.listen(0, "127.0.0.1", done),
    );
    const { port } = releaseServer.address() as AddressInfo;
    const updateEnv = {
      ...env,
      CREWPLANE_RELEASE_API: `http://127.0.0.1:${port}/latest`,
      CREWPLANE_RELEASE_BASE: `http://127.0.0.1:${port}/download`,
      CREWPLANE_CACHE_DIR: join(temp, "update-cache"),
      CREWPLANE_RELEASES_DIR: join(temp, "releases"),
      CREWPLANE_NO_AUTO_UPDATE: "1",
      // The plain build is release-marked at runtime for this acceptance.
      CREWPLANE_RELEASE_BUILD: "1",
    };
    // Async execution keeps this process's release server responsive.
    const update = (
      args: string[],
      options: { bin?: string; env?: Record<string, string> } = {},
    ) =>
      new Promise<{ status: number; stdout: string; stderr: string }>((done) =>
        execFile(
          options.bin ?? updateBin,
          args,
          {
            env: { ...updateEnv, ...options.env },
            encoding: "utf8",
            timeout: 120000,
          },
          (error, stdout, stderr) => {
            const code =
              error && typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : error
                  ? 1
                  : 0;
            done({ status: code, stdout, stderr });
          },
        ),
      );
    const version = () => update(["--version"]);

    // Signed-build variant. The key list override is honored by this plain
    // build only; build:release defines it away, so a shipped binary cannot be
    // pointed at other keys by its environment.
    const signer = generateKeyPairSync("ed25519");
    const signedEnv = {
      CREWPLANE_TEST_RELEASE_KEYS: JSON.stringify({
        keys: [
          {
            id: "acceptance",
            publicKey: signer.publicKey
              .export({ format: "der", type: "spki" })
              .subarray(-32)
              .toString("base64"),
          },
        ],
      }),
      CREWPLANE_CACHE_DIR: join(temp, "signed-cache"),
      CREWPLANE_RELEASES_DIR: join(temp, "signed-releases"),
    };
    const signedBin = join(updateDirectory, "signed", "crewplane");
    mkdirSync(join(updateDirectory, "signed"), { recursive: true });
    copyFileSync(bin, signedBin);
    const before = readFileSync(signedBin);
    const unsigned = await update(["update"], {
      bin: signedBin,
      env: signedEnv,
    });
    assert.notEqual(unsigned.status, 0, "unsigned release must be refused");
    assert.match(unsigned.stderr, /signature missing/);
    assert.equal(readFileSync(signedBin).equals(before), true);
    releaseSignature = sign(
      null,
      Buffer.from(
        `crewplane-release-v1\nv9.9.9\n${releaseAsset}\n${releaseHash}\n`,
      ),
      signer.privateKey,
    ).toString("base64");
    const signedUpdate = await update(["update"], {
      bin: signedBin,
      env: signedEnv,
    });
    assert.equal(signedUpdate.status, 0, signedUpdate.stderr);
    const signedOutcome = JSON.parse(signedUpdate.stdout) as {
      status: string;
      integrity: string;
      signingKey: string;
    };
    assert.equal(signedOutcome.status, "updated");
    assert.equal(signedOutcome.integrity, "signed");
    assert.equal(signedOutcome.signingKey, "acceptance");
    assert.equal(readFileSync(signedBin).equals(releaseBytes), true);
    releaseSignature = null;

    // A real release build must ignore the test key override. Build it to a
    // temp file (dist/crewplane is shared), point the override at a key and
    // serve no signature: it must still update on the checksum alone.
    const releaseBinary = join(temp, "release-build", "crewplane");
    mkdirSync(join(temp, "release-build"), { recursive: true });
    const buildScript = (
      JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts["build:release"];
    if (
      buildScript === undefined ||
      !buildScript.includes("--outfile dist/crewplane")
    )
      throw new Error("build:release script changed shape");
    const built = spawnSync(
      "sh",
      [
        "-c",
        buildScript.replace(
          "--outfile dist/crewplane",
          `--outfile '${releaseBinary}'`,
        ),
      ],
      { encoding: "utf8", timeout: 240000 },
    );
    assert.equal(built.status, 0, built.stderr);
    const releaseText = readFileSync(releaseBinary).toString("latin1");
    const readName = "process.env.CREWPLANE_TEST_RELEASE_KEYS";
    for (
      let at = releaseText.indexOf(readName);
      at !== -1;
      at = releaseText.indexOf(readName, at + 1)
    )
      assert.equal(
        releaseText.startsWith("=undefined", at + readName.length),
        true,
        "release bundle must not read CREWPLANE_TEST_RELEASE_KEYS",
      );
    const overrideRelease = join(updateDirectory, "releasebuild", "crewplane");
    mkdirSync(join(updateDirectory, "releasebuild"), { recursive: true });
    copyFileSync(releaseBinary, overrideRelease);
    releaseSignature = null;
    const ignored = await update(["update"], {
      bin: overrideRelease,
      env: {
        ...signedEnv,
        CREWPLANE_CACHE_DIR: join(temp, "rb-cache"),
        CREWPLANE_RELEASES_DIR: join(temp, "rb-releases"),
      },
    });
    assert.equal(ignored.status, 0, ignored.stderr);
    assert.doesNotMatch(ignored.stderr, /signature/);
    const ignoredOutcome = JSON.parse(ignored.stdout) as {
      status: string;
      integrity: string;
    };
    assert.equal(ignoredOutcome.status, "updated");
    assert.equal(ignoredOutcome.integrity, "sha256");
    const checked = await update(["update", "--check"]);
    assert.equal(checked.status, 0, checked.stderr);
    const available = JSON.parse(checked.stdout) as {
      status: string;
      current: string;
      latest: string;
    };
    assert.equal(available.status, "available");
    assert.equal(available.current, pkg.version);
    assert.equal(available.latest, "9.9.9");
    assert.equal((await version()).stdout.trim(), pkg.version);

    const updated = await update(["update"]);
    assert.equal(updated.status, 0, updated.stderr);
    assert.equal(
      (JSON.parse(updated.stdout) as { status: string }).status,
      "updated",
    );
    assert.equal(
      (JSON.parse(updated.stdout) as { integrity: string }).integrity,
      "sha256",
    );
    assert.equal(readFileSync(updateBin).equals(releaseBytes), true);
    assert.notEqual(statSync(updateBin).mode & 0o111, 0);
    assert.equal((await version()).stdout.trim(), "9.9.9");

    // The release we just replaced must stay reachable and still work: it is a
    // real binary, not a stub, and it must never replace itself.
    const retained = join(temp, "releases", pkg.version, "crewplane");
    assert.equal(
      existsSync(retained),
      true,
      "replaced release was not retained",
    );
    const retainedVersion = await new Promise<string>((done, fail) =>
      execFile(
        retained,
        ["--version"],
        {
          env: { ...updateEnv, CREWPLANE_NO_AUTO_UPDATE: "" },
          encoding: "utf8",
        },
        (error, stdout) => (error ? fail(error) : done(stdout)),
      ),
    );
    assert.equal(retainedVersion.trim(), pkg.version);
    const retainedCheck = await new Promise<string>((done, fail) =>
      execFile(
        retained,
        ["update", "--check"],
        {
          env: { ...updateEnv, CREWPLANE_NO_AUTO_UPDATE: "" },
          encoding: "utf8",
        },
        (error, stdout) => (error ? fail(error) : done(stdout)),
      ),
    );
    assert.equal(
      (JSON.parse(retainedCheck) as { status: string }).status,
      "unsupported",
      "a retained copy must never be an update target",
    );

    // Dispatch is driven by the real binary, not by the downloaded stub: the
    // stub ignores argv and prints its version, so it can prove nothing about
    // pin handling. Here the pristine release runs with a project pinned to an
    // older release that is installed in the retained layout.
    const dispatchReleases = join(temp, "dispatch-releases");
    const oldRelease = join(dispatchReleases, "0.3.0");
    mkdirSync(oldRelease, { recursive: true });
    writeFileSync(
      join(oldRelease, "crewplane"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo 0.3.0; exit 0; fi',
        "echo DISPATCHED_OLD_RELEASE",
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    const pinnedBefore = readFileSync(join(root, "crewplane.json"), "utf8");
    try {
      writeFileSync(
        join(root, "crewplane.json"),
        JSON.stringify({
          ...(JSON.parse(pinnedBefore) as Record<string, unknown>),
          version: 2,
          requiredVersion: "0.3.0",
        }),
      );
      const dispatchEnv = { ...env, CREWPLANE_RELEASES_DIR: dispatchReleases };
      const runPinned = (releaseEnv: Record<string, string>) =>
        new Promise<{ status: number; stdout: string; stderr: string }>(
          (done) =>
            execFile(
              bin,
              ["--project", root, "status"],
              { env: releaseEnv, encoding: "utf8", timeout: 30000 },
              (error, stdout, stderr) =>
                done({
                  status:
                    error &&
                    typeof (error as { code?: unknown }).code === "number"
                      ? (error as { code: number }).code
                      : error
                        ? 1
                        : 0,
                  stdout,
                  stderr,
                }),
            ),
        );

      const dispatched = await runPinned(dispatchEnv);
      assert.equal(dispatched.status, 0, dispatched.stderr);
      assert.equal(dispatched.stdout.includes("DISPATCHED_OLD_RELEASE"), true);
      assert.equal(
        dispatched.stderr.includes("Project requires Crewplane"),
        false,
        "dispatch should serve the pinned release, not refuse",
      );

      // Without a verified copy of the pinned release the same command refuses.
      const missing = await runPinned({
        ...env,
        CREWPLANE_RELEASES_DIR: join(temp, "no-releases"),
      });
      assert.equal(missing.status, 1);
      assert.equal(missing.stdout.includes("DISPATCHED_OLD_RELEASE"), false);
      assert.equal(
        missing.stderr.includes("Project requires Crewplane 0.3.0"),
        true,
      );
      assert.equal(
        missing.stderr.includes("dispatch:"),
        true,
        "the refusal must say why dispatch was skipped",
      );
    } finally {
      writeFileSync(join(root, "crewplane.json"), pinnedBefore);
    }

    // A plain project command must schedule the detached updater, which then
    // replaces the stale binary without the foreground command waiting.
    const autoBin = join(updateDirectory, "auto", "crewplane");
    mkdirSync(join(updateDirectory, "auto"), { recursive: true });
    copyFileSync(bin, autoBin);
    const autoEnv = {
      ...env,
      CREWPLANE_RELEASE_API: updateEnv.CREWPLANE_RELEASE_API,
      CREWPLANE_RELEASE_BASE: updateEnv.CREWPLANE_RELEASE_BASE,
      CREWPLANE_CACHE_DIR: join(temp, "auto-cache"),
      CREWPLANE_RELEASE_BUILD: "1",
      CREWPLANE_NO_AUTO_UPDATE: "",
    };
    // A project .env must not be able to disable or redirect the updater.
    const dotenvDirectory = join(temp, "dotenv-project");
    mkdirSync(dotenvDirectory, { recursive: true });
    writeFileSync(
      join(dotenvDirectory, ".env"),
      "CREWPLANE_NO_AUTO_UPDATE=1\n",
    );
    const ran = await new Promise<{ status: number; stderr: string }>((done) =>
      execFile(
        autoBin,
        ["--project", root, "status"],
        {
          env: autoEnv,
          cwd: dotenvDirectory,
          encoding: "utf8",
          timeout: 30000,
        },
        (error, _stdout, stderr) =>
          done({
            status: error
              ? typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : 1
              : 0,
            stderr,
          }),
      ),
    );
    assert.equal(ran.status, 0, ran.stderr);
    const replaced = () => {
      try {
        return readFileSync(autoBin).equals(releaseBytes);
      } catch {
        return false;
      }
    };
    await until(replaced, "detached automatic update replaces the executable");
    const autoVersion = await new Promise<string>((done) => {
      execFile(
        autoBin,
        ["--version"],
        { env: autoEnv, encoding: "utf8", timeout: 120000 },
        (_error, stdout) => done(stdout.trim()),
      );
    });
    assert.equal(autoVersion, "9.9.9");
  } finally {
    await new Promise<void>((done) => releaseServer.close(() => done()));
  }

  // Project policy v2 works without Node/Bun and prevents a pinned binary from
  // scheduling its global automatic updater. Restore the policy afterwards.
  const previousPolicy = readFileSync(join(root, "crewplane.json"), "utf8");
  const pinnedCache = join(temp, "pinned-update-cache");
  const pinnedEnvironment = {
    ...env,
    CREWPLANE_RELEASE_BUILD: "1",
    CREWPLANE_NO_AUTO_UPDATE: "",
    CREWPLANE_CACHE_DIR: pinnedCache,
  };
  try {
    writeFileSync(
      join(root, "project-guide.md"),
      "SYNTHETIC_PROJECT_PROMPT_SENTINEL",
    );
    writeFileSync(
      join(root, "crewplane.json"),
      JSON.stringify({
        ...JSON.parse(previousPolicy),
        version: 2,
        requiredVersion: pkg.version,
        promptFiles: { captain: ["project-guide.md"] },
      }),
    );
    const rendered = spawnSync(
      bin,
      ["--project", root, "agents", "prompt", "captain"],
      { env: pinnedEnvironment, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(rendered.status, 0, rendered.stderr);
    assert(rendered.stdout.includes("SYNTHETIC_PROJECT_PROMPT_SENTINEL"));
    assert(
      !existsSync(pinnedCache),
      "pinned project commands must not schedule a background updater",
    );
    writeFileSync(
      join(root, "crewplane.json"),
      JSON.stringify({
        ...JSON.parse(previousPolicy),
        version: 2,
        requiredVersion: "999.0.0",
      }),
    );
    const refused = spawnSync(bin, ["--project", root, "status"], {
      env: pinnedEnvironment,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.notEqual(refused.status, 0);
    assert(refused.stderr.includes("Project requires Crewplane 999.0.0"));
  } finally {
    writeFileSync(join(root, "crewplane.json"), previousPolicy);
  }

  // Legacy in-store control state fails closed until explicitly migrated.
  const legacyProject = join(temp, "legacy-project");
  mkdirSync(legacyProject);
  git("init", "-q", "--initial-branch=main", legacyProject);
  const legacyRun = (...args: string[]) =>
    spawnSync(bin, ["--project", legacyProject, ...args], {
      env,
      encoding: "utf8",
      timeout: 15000,
    });
  assert.equal(legacyRun("init").status, 0);
  // The dashboard is started while the project is still clean (the CLI would
  // refuse to start it under a legacy layout); the layout appears under it.
  const legacyPort = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
  let output = "";
  const legacyDashboard = spawn(
    bin,
    [
      "--project",
      legacyProject,
      "dashboard",
      "--port",
      String(legacyPort),
      "--controls",
      "true",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(legacyDashboard);
  legacyDashboard.stdout?.on("data", (b) => (output += b.toString()));
  legacyDashboard.stderr?.on("data", (b) => (output += b.toString()));
  await until(async () => output.includes("Controls URL"), "legacy dashboard");
  const urls = new RegExp(
    `http://127.0.0.1:${legacyPort}/#token=([A-Za-z0-9_-]+)&controls=([A-Za-z0-9_-]+)`,
  ).exec(output);
  assert(urls, "legacy controls URL printed");
  const [, legacyRead = "", legacyControls = ""] = urls;
  const legacyDirectory = join(legacyProject, ".crewplane-state/supervisor");
  mkdirSync(legacyDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(legacyDirectory, "state.json"),
    JSON.stringify({
      version: 2,
      running: false,
      checkedAt: "2000-01-01T00:00:00.000Z",
      pid: 4207337,
      draining: false,
      held: [],
      commands: [],
      notices: {},
      records: {},
    }),
  );
  const refusedLegacy = legacyRun("resume", "--all", "true");
  assert.equal(refusedLegacy.status, 1);
  assert.equal(refusedLegacy.stdout, "");
  assert.match(refusedLegacy.stderr, /run `crewplane migrate`/);
  assert.equal(legacyRun("--version").status, 0);
  // The compiled dashboard makes the same decisions as the compiled CLI on a
  // legacy layout: widening refused (409), narrowing queued where the CLI does.
  {
    const legacyOrigin = `http://127.0.0.1:${legacyPort}`;
    const legacyPost = (body: unknown) =>
      fetch(`${legacyOrigin}/api/control`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: legacyOrigin,
          "x-crewplane-token": legacyControls,
          "x-crewplane-session": legacyRead,
        },
        body: JSON.stringify(body),
      });
    const refusedByDashboard = await legacyPost({
      action: "resume",
      lane: "builder",
      expectRev: 0,
      requestId: randomUUID(),
    });
    assert.equal(refusedByDashboard.status, 409);
    assert.equal(
      ((await refusedByDashboard.json()) as { code: string }).code,
      "LEGACY_LAYOUT",
    );
    const queuedCommands = () => {
      const commands = join(controlOf(legacyProject), "commands");
      return existsSync(commands)
        ? readdirSync(commands).filter((n) => n.endsWith(".json"))
        : [];
    };
    assert.deepEqual(queuedCommands(), []);
    const accepted = await legacyPost({ action: "pause", lane: "builder" });
    assert.equal(accepted.status, 200);
    const [viaDashboard = ""] = queuedCommands();
    const meaning = (name: string) => {
      const { at, v, issuer, id, ...rest } = JSON.parse(
        readFileSync(join(controlOf(legacyProject), "commands", name), "utf8"),
      );
      return JSON.stringify(rest);
    };
    const fromDashboard = meaning(viaDashboard);
    rmSync(join(controlOf(legacyProject), "commands", viaDashboard));
    assert.equal(legacyRun("pause", "--lane", "builder").status, 0);
    const [viaCli = ""] = queuedCommands();
    assert.equal(meaning(viaCli), fromDashboard);
    // Leave nothing for the migration below to trip over.
    rmSync(controlOf(legacyProject), { recursive: true, force: true });
    legacyDashboard.kill("SIGTERM");
    await closed(legacyDashboard);
  }
  const dry = JSON.parse(legacyRun("migrate", "--dry-run").stdout);
  assert.equal(dry.status, "dry-run");
  assert(existsSync(join(legacyDirectory, "state.json")));
  assert.equal(legacyRun("migrate").status, 1); // a digest is required
  assert.match(dry.digest, /^[a-f0-9]{64}$/);
  writeFileSync(join(legacyDirectory, "planted-after-review.bin"), "OPAQUE");
  const migrated = JSON.parse(
    legacyRun("migrate", "--accept-config", dry.digest).stdout,
  );
  assert(
    !existsSync(join(controlOf(legacyProject), "planted-after-review.bin")),
  );
  assert.equal(migrated.status, "migrated");
  assert.equal(migrated.to, controlOf(legacyProject));
  assert(!existsSync(legacyDirectory));
  assert(existsSync(join(controlOf(legacyProject), "state.json")));
  assert.equal(legacyRun("status").status, 0);
  assert.equal(
    JSON.parse(legacyRun("migrate").stdout).status,
    "nothing-to-migrate",
  );

  console.log(
    "Standalone acceptance passed: no Node/Bun on PATH; two worktrees, messages, pinned review, author correction/session reuse, linear integration, embedded assets/traces, intentional stop, crash recovery and checksum-verified self-update.",
  );
} finally {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  await Promise.all(
    children.map((child) => closed(child).catch(() => child.kill("SIGKILL"))),
  );
  rmSync(temp, { recursive: true, force: true });
}
