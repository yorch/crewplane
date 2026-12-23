import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlDirectory } from "../src/control.ts";
import { isProcessAlive } from "../src/liveness.ts";
import { until } from "./support/wait.ts";

/** Halting and getting back to safe when something is already wrong. */

const linux = process.platform === "linux";
const compiled = resolve("dist/crewplane");
const runners: Array<[string, string[]]> = [
  ["source", ["bun", resolve("src/cli.ts")]],
  ["compiled", [compiled]],
];
const scratch: string[] = [];
const started: ChildProcess[] = [];
const supervisors: number[] = [];
const agents = new Set<number>();
const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    return process.kill(pid, name);
  } catch {
    return false;
  }
};
afterEach(async () => {
  // The supervisor first: it saves its state every second, also into a
  // directory that is being removed. Its PID is its own while the parent,
  // which never reaps it, is there.
  const stopping = supervisors.splice(0);
  for (const pid of stopping) signal(pid, "SIGKILL");
  for (const child of started.splice(0)) child.kill("SIGKILL");
  for (const pid of agents) signal(-pid, "SIGKILL");
  agents.clear();
  await until(
    () => !stopping.some((pid) => isProcessAlive(pid)),
    10000,
    "the end of the supervisors",
  );
  for (const path of scratch.splice(0)) {
    spawnSync("chmod", ["-R", "u+rwX", path]);
    rmSync(path, { recursive: true, force: true });
  }
});

/** A configured project whose fake Codex runs `body` and then hangs. */
function project(body = "") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-halt-")));
  scratch.push(base);
  const root = join(base, "project");
  mkdirSync(join(root, "tasks"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(base, "home"),
    CREWPLANE_COORD_DIR: "",
    CREWPLANE_STATE_DIR: join(base, "state"),
    CREWPLANE_CACHE_DIR: join(base, "cache"),
    CREWPLANE_NO_AUTO_UPDATE: "1",
    CREWPLANE_RELEASES_DIR: join(base, "releases-absent"),
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "crewplane.json"), '{"version":1}\n');
  writeFileSync(join(root, "tasks/T1.md"), "# One\nOwner: implementer.\n");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  const binary = join(base, "codex");
  writeFileSync(
    binary,
    `#!/bin/sh
cat >/dev/null
echo '{"type":"thread.started","thread_id":"00000000-0000-4000-8000-000000000001"}'
${body}
exec sleep 300
`,
  );
  chmodSync(binary, 0o755);
  const run = (runner: string[], ...args: string[]) => {
    const [file = "", ...rest] = [...runner, "--project", root, ...args];
    return spawnSync(file, rest, { env, encoding: "utf8", timeout: 30000 });
  };
  const control = controlDirectory(root, env);
  const state = () =>
    JSON.parse(readFileSync(join(control, "state.json"), "utf8"));
  const p = {
    base,
    root,
    env,
    binary,
    control,
    run,
    state,
    record: () => {
      const [record] = Object.values(state().records ?? {});
      return record as Record<string, unknown> | undefined;
    },
    configure() {
      const file = join(base, "config.json");
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          binary,
          allowedTasks: ["T1"],
          confirmedStoppedAt: new Date().toISOString(),
          maxParallel: 1,
          intervalSeconds: 1,
          maxRunMinutes: 5,
          maxRunsPerHour: 5,
          lanes: { coordinator: { enabled: true } },
        }),
      );
      const done = run([compiled], "configure", "--file", file);
      expect(done.status, done.stderr).toBe(0);
    },
    /** Starts a supervisor below a parent that never reaps it; its PID. */
    async start() {
      const parent = spawn(
        "sh",
        [
          "-c",
          '"$@" >/dev/null 2>"$ERR" & echo $!; exec sleep 300',
          "sh",
        ].concat([compiled, "--project", root, "start"]),
        {
          env: { ...env, ERR: join(base, "start.log") },
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      started.push(parent);
      const pid = await new Promise<number>((done) =>
        parent.stdout?.once("data", (text) => done(Number(text))),
      );
      supervisors.push(pid);
      return pid;
    },
    log: () => readFileSync(join(base, "start.log"), "utf8"),
    /** Waits until the coordinator's agent runs; its PID. */
    async agent() {
      const pid = await until(
        () => {
          try {
            const record = p.record();
            return record?.sessionId ? (record.pid as number) : 0;
          } catch {
            return 0;
          }
        },
        20000,
        () => `a running agent\n${p.log()}`,
      );
      agents.add(pid);
      return pid;
    },
  };
  return p;
}

describe.each(runners)("%s CLI", (_name, runner) => {
  it("says that there is nothing to stop, and keeps saying it", () => {
    const p = project();
    p.configure();
    for (let attempt = 0; attempt < 2; attempt++) {
      const stopped = p.run(runner, "stop");
      expect(stopped.status).toBe(0);
      expect(stopped.stderr).toBe(
        "crewplane: no supervisor and no agent is running; nothing to stop\n",
      );
    }
  });

  it.runIf(linux)(
    "treats a killed supervisor that nobody reaps as gone",
    async () => {
      const p = project();
      p.configure();
      const supervisor = await p.start();
      const agent = await p.agent();
      process.kill(supervisor, "SIGKILL");
      await until(
        () => /\) Z /.test(readFileSync(`/proc/${supervisor}/stat`, "utf8")),
        5000,
        "a zombie supervisor",
      );
      const status = p.run(runner, "status");
      const report = JSON.parse(status.stdout);
      expect(report.view.supervisor.observed).toBe("dead");
      expect(report.unsupervisedRuns).toMatchObject([
        { pid: agent, verified: true },
      ]);
      expect(status.stderr).toContain(`(PID ${agent})`);
      const refused = p.run([compiled], "start");
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`(PID ${agent})`);
      const kept = p.run(runner, "recover");
      expect(kept.status).toBe(1);
      expect(kept.stderr).toContain(`(PID ${agent})`);
      // A damaged state must not turn this into an all-clear.
      writeFileSync(join(p.control, "state.json"), '{"version":2,');
      const cancelled = p.run(runner, "cancel", "--all", "true");
      expect(cancelled.status, cancelled.stderr).toBe(0);
      expect(JSON.parse(cancelled.stdout)).toMatchObject({
        outcome: "applied",
        code: "UNSUPERVISED_ENDED",
        ended: [{ pid: agent }],
      });
      expect(isProcessAlive(agent)).toBe(false);
      const recovered = p.run(runner, "recover", "--confirm", "true");
      expect(recovered.status, recovered.stderr).toBe(0);
    },
    60000,
  );

  it("never gives an all-clear while a process holds the lease of a damaged state", async () => {
    const p = project();
    p.configure();
    writeFileSync(join(p.control, "state.json"), "{");
    writeFileSync(
      join(p.control, "watcher.lock"),
      JSON.stringify({
        pid: process.pid,
        token: "00000000-0000-4000-8000-000000000001",
      }),
      { mode: 0o600 },
    );
    const held = p.run(runner, "cancel", "--all", "true");
    expect(held.stderr).toContain(`PID ${process.pid} holds its lease`);
    expect(held.stderr).not.toContain("nothing to");
    rmSync(join(p.control, "watcher.lock"));
    // Nobody holds it now, but what the damaged state knew is unknown.
    const free = p.run(runner, "cancel", "--all", "true");
    expect(free.stderr).toContain(join(p.control, "state.json"));
    expect(free.stderr).toContain("ps -axo");
    expect(free.stderr).not.toContain("nothing to");
  });

  it("leads out of a damaged configuration without losing the file", () => {
    const p = project();
    p.configure();
    const setup = () =>
      p.run(
        runner,
        ...["setup", "--non-interactive", "true"],
        ...["--template", "codex", "--tasks", "T1"],
        ...["--confirm-stopped", "true", "--install", "true"],
      );
    p.env.PATH = `${p.base}:${process.env.PATH}`;
    writeFileSync(join(p.control, "config.json"), '{"version":1,"la');
    for (const args of [["start"], ["recover"], ["doctor"]]) {
      const told = p.run(args[0] === "start" ? [compiled] : runner, ...args);
      expect(told.stdout + told.stderr, args[0]).toContain("--install true");
    }
    const installed = setup();
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stderr).toContain("cannot be read");
    const aside = readdirSync(p.control).filter((n) =>
      n.startsWith("config.json.unreadable-"),
    );
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(p.control, aside[0] ?? ""), "utf8")).toBe(
      '{"version":1,"la',
    );
    expect(p.run(runner, "doctor").stdout).toContain('"config": "valid"');
    // Installing starts nothing.
    expect(readdirSync(p.control)).not.toContain("state.json");
  });

  // Root writes everywhere; the same with a full disk needs a mount.
  it.skipIf(process.getuid?.() === 0)(
    "says that nothing was queued when the control directory cannot be written",
    async () => {
      const p = project();
      p.configure();
      const supervisor = await p.start();
      const agent = await p.agent();
      expect(p.run(runner, "doctor").stdout).not.toContain(
        "CONTROL_UNWRITABLE",
      );
      expect(readdirSync(p.control).join()).not.toContain(".doctor-");
      const commands = join(p.control, "commands");
      chmodSync(commands, 0o500);
      try {
        for (const args of [
          ["pause", "--all", "true"],
          ["stop"],
          ["cancel", "--all", "true"],
        ]) {
          const failed = p.run(runner, ...args);
          expect(failed.status).toBe(1);
          expect(failed.stdout).toBe("");
          expect(failed.stderr).toContain(`${args[0]} was NOT queued`);
          expect(failed.stderr).toContain(p.control);
          expect(failed.stderr).toContain("permission denied (EACCES)");
          expect(failed.stderr).toContain(`(PID ${agent})`);
          expect(failed.stderr).toContain(`kill -TERM -- -${agent}`);
          expect(failed.stderr).toContain(`kill -TERM ${supervisor}`);
        }
        const doctor = p.run(runner, "doctor");
        expect(doctor.status).toBe(2);
        expect(JSON.parse(doctor.stdout).problems).toContainEqual({
          code: "CONTROL_UNWRITABLE",
          message: expect.stringContaining(commands),
        });
      } finally {
        chmodSync(commands, 0o700);
      }
    },
    60000,
  );
});

it("names the supervisor that runs, and that it is draining", async () => {
  const p = project();
  p.configure();
  const supervisor = await p.start();
  await p.agent();
  const second = p.run([compiled], "start");
  expect(second.status).toBe(1);
  expect(second.stderr).toContain(
    `A supervisor is already running (PID ${supervisor}). See \`crewplane status\``,
  );
  expect(p.run([compiled], "stop", "--wait", "15").status).toBe(0);
  const draining = p.run([compiled], "start");
  expect(draining.status).toBe(1);
  expect(draining.stderr).toContain(
    `A supervisor is already running (PID ${supervisor}) and draining`,
  );
  expect(draining.stderr).toContain("crewplane cancel --all true");
  expect(p.run([compiled], "cancel", "--all", "true").status).toBe(0);
  await until(
    () => p.log().includes("crewplane: supervisor stopped"),
    15000,
    "the end of the supervisor",
  );
}, 60000);

it.runIf(linux)(
  "names a process that a run left behind, and confirms no cleanup before it ends",
  async () => {
    // The child leaves the agent's process group but keeps its output open.
    const p = project("SECRET=do-not-print setsid sleep 299 & exit 0");
    p.configure();
    await p.start();
    await until(
      () => {
        try {
          return p.record()?.cleanupUnverified === true;
        } catch {
          return false;
        }
      },
      20000,
      "a run that needs a cleanup confirmation",
    );
    const status = p.run([compiled], "status");
    const [cleanup] = JSON.parse(status.stdout).unconfirmedCleanups;
    // Whether every process could be read depends on what else runs here (a
    // sandboxed browser cannot be); run-ownership.test.ts covers both answers.
    expect(cleanup).toMatchObject({ lane: "coordinator" });
    expect(cleanup.pids).toHaveLength(1);
    const pid = cleanup.pids[0] as number;
    agents.add(pid);
    expect(readFileSync(`/proc/${pid}/comm`, "utf8")).toBe("sleep\n");
    expect(status.stderr).toContain(`PID ${pid}`);
    expect(status.stdout + status.stderr).not.toContain("do-not-print");
    const confirm = () =>
      p.run(
        [compiled],
        ...["retry", "--lane", "coordinator", "--confirm-cleanup", "true"],
        ...["--text", "Synthetic", "--wait", "15"],
      );
    const refused = confirm();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(`PID ${pid}`);
    expect(refused.stderr).toContain("nothing was queued");
    expect(p.record()?.cleanupUnverified).toBe(true);
    process.kill(pid, "SIGKILL");
    await until(() => !isProcessAlive(pid), 5000, "the end of the process");
    const confirmed = confirm();
    expect(confirmed.status, confirmed.stderr).toBe(0);
    expect(JSON.parse(confirmed.stdout).code).toBe("CLEANUP_ACKNOWLEDGED");
    p.run([compiled], "stop", "--cancel-active", "true");
  },
  60000,
);

it.runIf(linux)(
  "gives no all-clear without a supervisor while a run left a process behind",
  async () => {
    const p = project("setsid sleep 298 & exit 0");
    p.configure();
    const supervisor = await p.start();
    await until(
      () => {
        try {
          return p.record()?.cleanupUnverified === true;
        } catch {
          return false;
        }
      },
      20000,
      "a run that needs a cleanup confirmation",
    );
    const status = JSON.parse(p.run([compiled], "status").stdout);
    const pid = status.unconfirmedCleanups[0].pids[0] as number;
    agents.add(pid);
    process.kill(supervisor, "SIGKILL");
    await until(
      () => !isProcessAlive(supervisor),
      5000,
      "the end of the supervisor",
    );
    const cancel = p.run([compiled], "cancel", "--all", "true");
    expect(cancel.stderr).not.toContain("no agent is running");
    expect(cancel.stderr).toContain(`PID ${pid}`);
  },
  60000,
);
