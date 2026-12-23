/** Native lifecycle acceptance: real signals/groups, compiled controlled adapters only. */

import assert from "node:assert/strict";
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeProcess } from "../src/liveness.ts";
import { until as poll } from "./support/wait.ts";

if (process.platform !== "darwin" && process.platform !== "linux")
  throw Error("Lifecycle acceptance requires macOS/Linux");
const parent = realpathSync(
    mkdtempSync(join(tmpdir(), "crewplane-native-life-")),
  ),
  tools = join(parent, "tools"),
  bin = join(tools, "crewplane"),
  harness = join(tools, "fixture-harness");
mkdirSync(tools);
copyFileSync(resolve("dist/crewplane"), bin);
const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
symlinkSync(gitPath, join(tools, "git"));
assert(
  (
    await Bun.build({
      entrypoints: [resolve("tests/fixtures/lifecycle-harness.ts")],
      compile: { outfile: harness },
    })
  ).success,
);
const controllers: ChildProcess[] = [],
  terminals: Bun.Subprocess[] = [],
  groups = new Set<number>(),
  escaped = new Set<number>();
// Signal 0 also sees a killed process that its new parent has not reaped yet;
// where that can last, ask probeProcess.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
const until = (check: () => boolean, label: string, limit = 20000) =>
  poll(check, limit, `Native lifecycle: ${label}`, 30);
const exit = async (child: ChildProcess, limit = 15000) => {
  await until(
    () => child.exitCode !== null || child.signalCode !== null,
    "controller exit",
    limit,
  );
};
let logs = "";
function setup(name: string, mode: string, interval = 1) {
  const root = join(parent, name);
  mkdirSync(root);
  const env = {
    ...process.env,
    PATH: tools,
    HOME: join(parent, "home"),
    // Control state is private and outside the project; keep it hermetic.
    CREWPLANE_STATE_DIR: join(parent, "state"),
    CREWPLANE_COORD_DIR: "",
    CREWPLANE_NO_AUTO_UPDATE: "1",
    // Keep dispatch hermetic: never resolve this machine's retained releases.
    CREWPLANE_RELEASES_DIR: join(parent, "releases"),
    CREWPLANE_FIXTURE_MODE: mode,
    CREWPLANE_FIXTURE_PID_FILE: join(
      root,
      ".crewplane-local/fixture-pids.json",
    ),
  };
  mkdirSync(env.HOME, { recursive: true });
  const cli = (...args: string[]) => {
    const r = spawnSync(bin, ["--project", root, ...args], {
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
      stdio: "pipe",
    });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  cli("init");
  mkdirSync(join(root, ".crewplane-local"));
  writeFileSync(
    join(root, "crewplane.json"),
    JSON.stringify({
      version: 1,
      coordinator: "captain",
      reviewers: [],
      reviewerRoles: {},
    }),
  );
  writeFileSync(
    join(root, "AGENTS.md"),
    "Synthetic lifecycle fixture, no real workflows.\n",
  );
  git("add", ".");
  git("commit", "-qm", "test: synthetic lifecycle baseline");
  const config = join(root, ".crewplane-local/config.json");
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      binary: harness,
      allowedTasks: [],
      maxParallel: 1,
      intervalSeconds: interval,
      maxRunMinutes: 1,
      maxRunsPerHour: 10,
      confirmedStoppedAt: new Date().toISOString(),
      lanes: {
        captain: {
          enabled: true,
          passEnv: ["CREWPLANE_FIXTURE_MODE", "CREWPLANE_FIXTURE_PID_FILE"],
        },
      },
    }),
  );
  cli("configure", "--file", config);
  // Independently authored expectation of the control directory location.
  const control = join(
    parent,
    "state/crewplane/projects",
    createHash("sha256").update(root).digest("hex").slice(0, 24),
  );
  const state = () => {
    try {
      return JSON.parse(readFileSync(join(control, "state.json"), "utf8"));
    } catch {
      return null;
    }
  };
  const records = () =>
    Object.values(state()?.records ?? {}) as Array<{
      pid?: number;
      processGroupId?: number;
      status: string;
      sessionId?: string;
      cleanupUnverified?: boolean;
      pauseKind?: string;
      reason?: string;
    }>;
  const start = (...wrapper: string[]) => {
    const [file = bin, ...args] = [...wrapper, bin, "--project", root, "start"];
    const child = spawn(file, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    controllers.push(child);
    child.stdout?.on("data", (b) => (logs += b));
    child.stderr?.on("data", (b) => (logs += b));
    return child;
  };
  const pids = () => {
    try {
      return JSON.parse(
        readFileSync(env.CREWPLANE_FIXTURE_PID_FILE, "utf8"),
      ) as { leader: number; child: number };
    } catch {
      return null;
    }
  };
  const collect = () => {
    const pid = pids();
    if (pid) {
      groups.add(pid.leader);
      if (mode === "escaped-stdio") escaped.add(pid.child);
    }
    for (const r of records())
      if (r.processGroupId) groups.add(r.processGroupId);
  };
  return {
    root,
    env,
    control,
    cli,
    state,
    records,
    start,
    pids,
    collect,
    setMode: (mode: string) => {
      env.CREWPLANE_FIXTURE_MODE = mode;
    },
  };
}
try {
  // An enabled coordinator receives a prompt only after durable launch identity.
  const idle = setup("idle", "idle", 60),
    idleController = idle.start();
  await until(
    () => idle.records().some((r) => r.status === "idle" && !!r.sessionId),
    "enabled coordinator session persistence",
  );
  const stoppedAt = Date.now();
  idleController.kill("SIGTERM");
  await exit(idleController, 5000);
  assert(
    Date.now() - stoppedAt < 5000,
    "idle SIGTERM must wake the 60-second wait",
  );
  assert.equal(idle.cli("status").desired.desiredRunning, false);
  assert(!existsSync(join(idle.control, "watcher.lock")));
  // An in-flight drain retains the lease until native completion and trace settlement.
  const drain = setup("drain", "drain"),
    draining = drain.start();
  await until(() => !!drain.pids(), "running drain fixture");
  drain.collect();
  draining.kill("SIGTERM");
  await until(() => drain.state()?.draining === true, "drain intent");
  assert(existsSync(join(drain.control, "watcher.lock")));
  await exit(draining);
  assert(
    drain
      .records()
      .every((r) => r.status !== "running" && !r.pid && !r.processGroupId),
  );
  assert(!existsSync(join(drain.control, "watcher.lock")));
  const traceDirectory = join(
    drain.root,
    ".crewplane-state/operational-traces",
  );
  const settled = readdirSync(traceDirectory)
    .filter((f) => f.endsWith(".meta.json"))
    .map((f) => JSON.parse(readFileSync(join(traceDirectory, f), "utf8")));
  assert(settled.length > 0 && settled.every((t) => t.status !== "running"));
  // Closing the terminal drains like SIGTERM: the running agent finishes and
  // is recorded, although nothing can be written to that terminal any more.
  const hangup = setup("hangup", "drain"),
    hungUp = Bun.spawn([bin, "--project", hangup.root, "start"], {
      env: hangup.env,
      terminal: { data: (_, bytes) => (logs += Buffer.from(bytes)) },
    });
  terminals.push(hungUp);
  await until(() => !!hangup.pids(), "running hangup fixture");
  hangup.collect();
  hungUp.terminal?.close();
  await until(() => hangup.state()?.draining === true, "hangup drain intent");
  hungUp.kill("SIGHUP"); // A shell passes the hangup on as well: ignored.
  await until(() => hungUp.exitCode !== null, "hangup exit");
  assert.equal(hungUp.exitCode, 0);
  assert(hangup.records().every((r) => r.status === "idle" && !r.pid));
  assert.equal(hangup.cli("status").desired.reason, "intentional-stop");
  assert(!existsSync(join(hangup.control, "watcher.lock")));
  // The same when its output goes to a pipe whose reader died with the terminal.
  const piped = setup("piped", "drain"),
    pipedController = piped.start();
  await until(() => !!piped.pids(), "running piped fixture");
  piped.collect();
  pipedController.stdout?.destroy();
  pipedController.stderr?.destroy();
  pipedController.kill("SIGHUP");
  await exit(pipedController);
  assert.equal(pipedController.exitCode, 0);
  assert(piped.records().every((r) => r.status === "idle" && !r.pid));
  // `nohup crewplane start` survives a logout, and still stops when asked to.
  const nohup = setup("nohup", "drain"),
    nohupController = nohup.start("/usr/bin/nohup");
  await until(() => !!nohup.pids(), "running nohup fixture");
  nohup.collect();
  nohupController.kill("SIGHUP");
  await until(
    () => nohup.records().some((r) => r.status === "idle"),
    "nohup run completes",
  );
  await Bun.sleep(1500); // Longer than the supervisor takes to serve a signal.
  assert.equal(nohupController.exitCode, null);
  assert.equal(nohup.state()?.running, true);
  assert.notEqual(nohup.state()?.draining, true);
  nohupController.kill("SIGTERM");
  await exit(nohupController, 5000);
  assert.equal(nohupController.exitCode, 0);
  // Once a crashed native group is actually dead, restart pauses and explicit retry resumes its session.
  const recovery = setup("recovery", "hold-nochild"),
    crashed = recovery.start();
  await until(
    () => !!recovery.pids() && recovery.records().some((r) => !!r.sessionId),
    "recoverable session",
  );
  recovery.collect();
  const interrupted = recovery.pids();
  assert(interrupted);
  const originalSession = recovery.records()[0]?.sessionId;
  crashed.kill("SIGKILL");
  await exit(crashed);
  process.kill(-interrupted.leader, "SIGKILL");
  await until(() => !alive(-interrupted.leader), "dead recoverable group");
  recovery.setMode("recovery-idle");
  const recovered = recovery.start();
  await until(
    () =>
      recovery
        .records()
        .some(
          (r) => r.status === "paused" && /interrupted/.test(r.reason ?? ""),
        ),
    "restart pauses interrupted run",
  );
  assert.equal(recovery.records()[0]?.sessionId, originalSession);
  recovery.cli("retry", "--lane", "captain");
  await until(
    () =>
      recovery
        .records()
        .some((r) => r.status === "idle" && r.sessionId === originalSession),
    "explicit same-session recovery",
  );
  recovery.cli("stop");
  await exit(recovered);
  // A normal leader exit must not leave its background group writing behind it.
  const background = setup("background", "normal-background"),
    bgController = background.start();
  await until(() => !!background.pids(), "normal child identity");
  background.collect();
  const bg = background.pids();
  assert(bg);
  await until(
    () =>
      background.records().some((r) => r.status !== "running") &&
      !alive(-bg.leader),
    "normal process-group cleanup",
  );
  background.cli("stop");
  await exit(bgController);
  // The leader may be dead after a crash while its detached native group lives.
  const orphan = setup("orphan", "hold"),
    orphanController = orphan.start();
  await until(
    () => !!orphan.pids() && orphan.records().some((r) => !!r.sessionId),
    "live child and captured session",
  );
  orphan.collect();
  const old = orphan.pids();
  assert(old);
  orphanController.kill("SIGKILL");
  await exit(orphanController);
  process.kill(old.leader, "SIGKILL");
  await until(() => !alive(old.leader), "dead native leader");
  assert(alive(-old.leader), "fixture must leave live group member");
  const refused = orphan.start();
  await exit(refused, 5000);
  assert.notEqual(refused.exitCode, 0, "restart must refuse a live old group");
  assert.equal(orphan.pids()?.leader, old.leader);
  if (process.platform === "linux") {
    // The run id in the group's environment proves it is ours without a leader.
    const ended = orphan.cli("cancel", "--all", "true");
    assert.equal(ended.code, "UNSUPERVISED_ENDED");
    await until(
      () => probeProcess(-old.leader) === "dead",
      "cancel must end the abandoned group",
    );
    assert(
      orphan
        .records()
        .every((r) => r.status === "paused" && r.pauseKind === "failure"),
      "an abandoned run waits for an explicit retry",
    );
  } else process.kill(-old.leader, "SIGKILL");
  // With its leader alive the run is proven on every platform.
  const abandoned = setup("abandoned", "hold"),
    abandonedController = abandoned.start();
  await until(
    () => !!abandoned.pids() && abandoned.records().some((r) => !!r.sessionId),
    "abandoned run",
  );
  abandoned.collect();
  const left = abandoned.pids();
  assert(left);
  abandonedController.kill("SIGKILL");
  await exit(abandonedController);
  assert(alive(left.leader), "fixture must outlive its supervisor");
  assert.equal(
    abandoned.cli("status").unsupervisedRuns?.[0]?.verified,
    true,
    "status reports the abandoned run",
  );
  assert.equal(
    abandoned.cli("cancel", "--all", "true").code,
    "UNSUPERVISED_ENDED",
  );
  await until(
    () => probeProcess(-left.leader) === "dead",
    "cancel must end the abandoned run",
  );
  // An escaped stdio holder is unverified, never silently accepted as clean completion.
  const stdio = setup("stdio", "escaped-stdio"),
    stdioController = stdio.start();
  await until(() => !!stdio.pids(), "escaped stdio child");
  stdio.collect();
  await until(
    () =>
      stdio
        .records()
        .some((r) => r.status === "paused" && r.cleanupUnverified === true),
    "bounded stdio failure",
    25000,
  );
  stdio.cli("stop");
  await exit(stdioController);
  const stray = stdio.pids();
  if (stray && alive(stray.child)) process.kill(stray.child, "SIGKILL");
  // Exercise the actual one-minute production deadline and retained TERM→KILL group cleanup.
  const deadline = setup("deadline", "deadline"),
    deadlineController = deadline.start();
  await until(() => !!deadline.pids(), "deadline child identity");
  deadline.collect();
  const timed = deadline.pids();
  assert(timed);
  await until(
    () =>
      deadline
        .records()
        .some(
          (r) => r.status === "paused" && /Time budget/i.test(r.reason ?? ""),
        ),
    "timeout classification",
    85000,
  );
  await until(
    () => !alive(-timed.leader),
    "SIGTERM-ignoring group killed",
    20000,
  );
  assert(
    deadline.records().every((r) => r.cleanupUnverified !== true),
    "verified deadline cleanup must not require acknowledgement",
  );
  deadline.cli("stop");
  await exit(deadlineController);
  console.log(
    "Native lifecycle acceptance passed: enabled coordinator, durable prompt/PID/session handshake, prompt SIGTERM drain, hangup drain and nohup, process-group cleanup, in-flight drain, dead-group session recovery, live-group restart refusal, bounded escaped-stdio failure and real production deadline.",
  );
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  for (const child of controllers)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  for (const child of terminals) child.kill("SIGKILL");
  for (const group of groups)
    try {
      process.kill(-group, "SIGKILL");
    } catch {}
  for (const pid of escaped)
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  await Promise.all(
    controllers.map((child) => exit(child, 5000).catch(() => {})),
  );
  rmSync(parent, { recursive: true, force: true });
}
