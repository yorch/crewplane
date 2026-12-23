import { execFileSync, spawn, spawnSync } from "node:child_process";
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

const scratch: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});
const runners: Array<[string, string[]]> = [
  ["source", ["bun", resolve("src/cli.ts")]],
  ["compiled", [resolve("dist/crewplane")]],
];
function project(runner: string[]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-use-")));
  scratch.push(base);
  const root = join(base, "project");
  mkdirSync(root);
  const env = {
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
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git("add", ".");
  git("commit", "-qm", "test: seed");
  const run = (...args: string[]) =>
    spawnSync(
      runner[0] as string,
      [...runner.slice(1), "--project", root, ...args],
      { env, encoding: "utf8", timeout: 20000 },
    );
  const control = controlDirectory(root, env);
  return {
    base,
    root,
    env,
    git,
    run,
    control,
    store: join(root, ".crewplane-state"),
    json: (...args: string[]) => JSON.parse(run(...args).stdout),
    configure() {
      const binary = join(base, "codex");
      writeFileSync(binary, "#!/bin/sh\nexit 0\n");
      chmodSync(binary, 0o755);
      const lane = {
        enabled: true,
      };
      writeFileSync(
        join(base, "config.json"),
        JSON.stringify({
          version: 1,
          binary,
          allowedTasks: ["CP-1"],
          confirmedStoppedAt: new Date().toISOString(),
          maxParallel: 1,
          intervalSeconds: 1,
          maxRunMinutes: 5,
          maxRunsPerHour: 1,
          maxNoProgress: 1,
          maxTurnWaits: 1,
          lanes: { coordinator: lane },
        }),
      );
      return run("configure", "--file", join(base, "config.json"));
    },
  };
}
const waitFor = async (check: () => boolean) => {
  const deadline = Date.now() + 15000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 50));
  }
};

describe.each(runners)("%s CLI usability", (_name, runner) => {
  it("keeps halting and diagnosis working when crewplane.json is unusable", () => {
    const p = project(runner);
    p.run("init");
    for (const [content, reason] of [
      [",", "not valid JSON"],
      ['{"version":9}', "Unsupported project policy version"],
    ] as const) {
      writeFileSync(join(p.root, "crewplane.json"), content);
      for (const args of [
        ["status"],
        ["pause", "--all", "true"],
        ["cancel", "--all", "true"],
        ["stop"],
      ]) {
        const result = p.run(...args);
        expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(0);
        expect(result.stderr).toContain(reason);
      }
      const doctor = p.run("doctor");
      expect(doctor.status).toBe(2);
      const report = JSON.parse(doctor.stdout);
      expect(report.problems[0]).toMatchObject({ code: "POLICY_INVALID" });
      expect(report.problems[0].message).toContain(reason);
      for (const args of [
        ["resume", "--all", "true"],
        ["retry", "--lane", "coordinator"],
        ["start"],
        ["task", "list"],
      ]) {
        const refused = p.run(...args);
        expect(refused.status, args.join(" ")).toBe(1);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toContain(reason);
      }
    }
  });

  it("warns when no enabled agent fills a role, at configure and in doctor", () => {
    const p = project(runner);
    p.run("init");
    const configured = p.configure();
    expect(configured.status, configured.stderr).toBe(0);
    expect(configured.stderr).toContain(
      "no enabled agent for any reviewer among reviewer, visual",
    );
    expect(configured.stderr).not.toContain("the coordinator");
    const path = join(p.control, "config.json");
    const stored = JSON.parse(readFileSync(path, "utf8"));
    stored.lanes = { captain: { enabled: true } };
    writeFileSync(path, JSON.stringify(stored));
    const warning = p
      .json("doctor")
      .warnings.find((w: { code: string }) => w.code === "ROLE_UNFILLED");
    expect(warning.message).toContain("the coordinator coordinator");
    stored.lanes = {
      coordinator: { enabled: true },
      reviewer: { enabled: true },
    };
    writeFileSync(path, JSON.stringify(stored));
    expect(
      p.json("doctor").warnings.map((w: { code: string }) => w.code),
    ).not.toContain("ROLE_UNFILLED");
  });

  it("says a saved setup report is not a configuration", () => {
    const p = project(runner);
    p.run("init");
    const file = join(p.base, "preview.json");
    writeFileSync(
      file,
      JSON.stringify({ version: 1, mode: "non-interactive", config: {} }),
    );
    const refused = p.run("configure", "--file", file);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("setup report");
    expect(refused.stderr).toContain("--out");
  });

  it("does not wait for a control that the next start will refuse", () => {
    const p = project(runner);
    p.run("init");
    p.configure();
    const started = Date.now();
    const retried = p.run("retry", "--lane", "coordinator", "--wait", "30");
    expect(retried.status, retried.stderr).toBe(3);
    expect(Date.now() - started).toBeLessThan(15000);
    expect(JSON.parse(retried.stdout)).toMatchObject({ outcome: "queued" });
    expect(retried.stderr).toContain(
      "Run crewplane start, then run retry again",
    );
    expect(readdirSync(join(p.control, "commands"))).toHaveLength(1);
    // A pause still applies at the next start, so it is still waited for.
    const paused = p.run("pause", "--all", "true", "--wait", "1");
    expect(paused.status, paused.stderr).toBe(124);
  });

  it("names the agents that stay held after resume --all", () => {
    const p = project(runner);
    p.run("init");
    p.configure();
    writeFileSync(
      join(p.control, "state.json"),
      JSON.stringify({
        version: 2,
        running: false,
        draining: false,
        held: ["coordinator"],
        commands: [],
        records: {},
        notices: {},
      }),
    );
    const resumed = p.run("resume", "--all", "true");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stderr).toContain("still held individually: coordinator");
    expect(resumed.stderr).toContain("crewplane resume --lane ID");
    const lane = p.run("resume", "--lane", "coordinator");
    expect(lane.stderr).not.toContain("still held");
  });

  it("names what a bare resolve is missing", () => {
    const p = project(runner);
    p.run("init");
    const bare = p.run("resolve");
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain(
      "resolve needs --lane and --pause and --text and --approve true or --deny true",
    );
    expect(bare.stderr).toContain("Usage: crewplane");
    const both = p.run("resolve", "--approve", "true", "--deny", "true");
    expect(both.stderr).toContain("only one of --approve true or --deny true");
  });

  it("excludes the store from git however it was created", () => {
    const p = project(runner);
    expect(p.run("status").status).toBe(0);
    expect(p.git("status", "--porcelain")).toBe("");
  });

  it("reports in doctor what would make start or status fail", () => {
    const p = project(runner);
    p.run("init");
    p.run("pause", "--all", "true");
    const codes = () => {
      const report = p.json("doctor");
      return report.problems.map((x: { code: string }) => x.code);
    };
    expect(codes()).toEqual(["CONFIG_MISSING"]);
    writeFileSync(join(p.control, "state.json"), '{"version":2');
    writeFileSync(join(p.control, "desired.json"), "[");
    expect(codes()).toEqual([
      "STATE_INVALID",
      "STATE_INVALID",
      "CONFIG_MISSING",
    ]);
    rmSync(join(p.control, "state.json"));
    rmSync(join(p.control, "desired.json"));
    rmSync(join(p.store, "control-binding.json"));
    expect(codes()).toEqual(["BINDING_INVALID"]);
  });

  it("shows controls queued before the first start", () => {
    const p = project(runner);
    p.run("init");
    expect(p.json("status").view).toBeNull();
    p.run("pause", "--all", "true");
    expect(p.json("status").view).toMatchObject({
      supervisor: { observed: "not-started" },
      pendingControls: [{ action: "pause" }],
    });
  });

  it("reports a supervisor whose process is gone as dead", () => {
    const p = project(runner);
    p.run("init");
    p.run("pause", "--all", "true");
    writeFileSync(
      join(p.control, "state.json"),
      JSON.stringify({
        version: 2,
        running: true,
        checkedAt: new Date().toISOString(),
        pid: 2 ** 22 + 12345,
        draining: false,
        held: [],
        commands: [],
        records: {},
        notices: {},
      }),
    );
    expect(p.json("status").view.supervisor.observed).toBe("dead");
    const paused = p.run("pause", "--all", "true");
    expect(paused.stderr).toContain("no supervisor is running");
  });

  it("refuses values and flags it would otherwise ignore, naming the flag", () => {
    const p = project(runner);
    p.run("init");
    for (const [args, flag] of [
      [["stop", "--cancel-active", "yes"], "--cancel-active"],
      [["pause", "--all", "True"], "--all"],
      [["pause", "--lane", "a", "--deny", "true"], "--deny"],
      [["retry", "--lane", "a", "--approve", "maybe"], "--approve"],
      [["stop", "--lane", "a"], "--lane"],
      [["dashboard", "--controls", "yes"], "--controls"],
      // An explicit false is valid, so the next problem is the one reported.
      [["dashboard", "--controls", "false", "--port", "1"], "ort"],
      [["evidence", "list", "--file", "x"], "--file"],
      [["evidence", "manifest", "--run", "nope"], "--run"],
      [["migrate", "--accept-config", "abc"], "--accept-config"],
    ] as const) {
      const result = p.run(...args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr, args.join(" ")).toContain(flag);
      expect(result.stderr, args.join(" ")).not.toContain("unexpected");
    }
  });

  it("says what a refused control is missing and gives the right form", () => {
    const p = project(runner);
    p.run("init");
    for (const [args, missing] of [
      [["pause"], "exactly one of --lane ID or --all true"],
      [["cancel"], "cancel needs --lane and --run"],
      [["cancel", "--lane", "coordinator"], "cancel needs --run"],
      [["nudge", "--lane", "x"], "nudge needs --text"],
      [["resolve", "--lane", "x", "--approve", "true"], "--pause and --text"],
    ] as const) {
      const result = p.run(...args);
      expect(result.status).toBe(1);
      expect(result.stderr, args.join(" ")).toContain(missing);
      expect(result.stderr).toContain(`Usage: crewplane`);
      expect(result.stderr).toContain(`  ${args[0]}`);
    }
  });

  it("prints per-command usage for --help and help COMMAND", () => {
    const p = project(runner);
    for (const command of [
      "setup",
      "start",
      "init",
      "status",
      "stop",
      "migrate",
      "dashboard",
      "doctor",
    ]) {
      for (const args of [
        [command, "--help"],
        [command, "-h"],
        ["help", command],
      ]) {
        const result = p.run(...args);
        expect(result.status, args.join(" ")).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain(
          `Usage: crewplane [--project PATH] ${command}\n  ${command}`,
        );
        expect(result.stdout).not.toContain("Git and configured harnesses");
      }
    }
    expect(p.run("help", "nope").status).toBe(1);
    for (const [args, message] of [
      [["strat"], "Unknown command strat. Did you mean start?"],
      [["evid", "list"], "Unknown command evid. Did you mean evidence?"],
      [["frobnicate"], "Unknown command frobnicate. Run crewplane --help."],
      [["--projct", "x", "status"], "Unknown option --projct."],
    ] as const)
      expect(p.run(...args).stderr).toContain(message);
    expect(p.run("agents", "send", "--help").stdout).toContain("agents send");
  });

  it("explains raw errors", () => {
    const p = project(runner);
    p.run("init");
    for (const [args, message] of [
      [["configure", "--file", "."], "not a file"],
      [["task"], "crewplane task list"],
      [["agent"], "crewplane agent list"],
      [["--project", p.root, "status"], "--project given twice"],
      [["resume", "--lane", "coordinator"], "run crewplane setup"],
      [["dashboard", "--controls", "--port", "1"], "Invalid port"],
      [
        [
          ...["agents", "send", "--agent", "coordinator", "--to", "all"],
          ...["--kind", "note", "--text", "x"],
        ],
        "use question, answer, update, handoff, request",
      ],
    ] as const) {
      const result = p.run(...args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stderr).toContain(message);
    }
    const equals = spawnSync(
      runner[0] as string,
      [...runner.slice(1), `--project=${p.root}`, "status"],
      { env: p.env, encoding: "utf8" },
    );
    expect(equals.stderr).toContain("--project PATH");
    for (const [path, message] of [
      [join(p.base, "absent"), `does not exist: ${join(p.base, "absent")}`],
      [p.base, "run git init first"],
    ] as const)
      expect(
        spawnSync(
          runner[0] as string,
          [...runner.slice(1), "--project", path, "status"],
          { env: p.env, encoding: "utf8" },
        ).stderr,
      ).toContain(message);
    writeFileSync(join(p.base, "empty.json"), "{}");
    expect(
      p.run("configure", "--file", join(p.base, "empty.json")).stderr,
    ).toContain('needs "binary" or "binaries"');
    const doctor = p.json("doctor");
    expect(doctor.warnings[0].message).toContain("AGENTS.md");
  });

  it("accepts operator text that starts with dashes", () => {
    const p = project(runner);
    p.run("init");
    expect(p.configure().status).toBe(0);
    const queued = p.run(
      "nudge",
      "--lane",
      "coordinator",
      "--text",
      "--help is what to run",
    );
    expect(queued.status, queued.stderr).toBe(0);
    expect(JSON.parse(queued.stdout).queued).toBe("nudge");
    // The control log can then say where the command came from.
    const { id } = JSON.parse(queued.stdout);
    expect(
      JSON.parse(
        readFileSync(join(p.control, "commands", `${id}.json`), "utf8"),
      ).issuer,
    ).toBe("cli");
    const unknown = p.run("nudge", "--lane", "nobody", "--text", "x");
    expect(unknown.stderr).toContain(
      "Unknown configured agent nobody; configured: ",
    );
    expect(unknown.stderr).toContain("coordinator");
  });

  it("tells a new operator what to run next", () => {
    const p = project(runner);
    expect(p.json("init").next).toContain("crewplane doctor");
  });
});

it("announces a started supervisor and stops it despite a broken policy", async () => {
  const p = project([resolve("dist/crewplane")]);
  p.run("init");
  const configured = p.configure();
  expect(configured.status, configured.stderr).toBe(0);
  const child = spawn(
    resolve("dist/crewplane"),
    ["--project", p.root, "start"],
    { env: p.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(child);
  let out = "";
  let err = "";
  child.stdout?.on("data", (chunk) => {
    out += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    err += String(chunk);
  });
  const exited = new Promise<number | null>((done) =>
    child.once("exit", (code) => done(code)),
  );
  await waitFor(() => err.includes("Ctrl+C"));
  expect(err).toContain(`supervisor running (PID ${child.pid})`);
  expect(err).toContain(p.control);
  expect(err).toContain("enabled agents: coordinator");
  expect(err).toContain("allowed tasks: CP-1");
  expect(out).toBe("");
  writeFileSync(join(p.root, "crewplane.json"), ",");
  const stopped = p.run("stop", "--wait", "15");
  expect(stopped.status, stopped.stderr).toBe(0);
  expect(await exited).toBe(0);
  expect(
    JSON.parse(readFileSync(join(p.control, "state.json"), "utf8")).running,
  ).toBe(false);
}, 60000);
