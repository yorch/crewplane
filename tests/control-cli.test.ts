import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlDirectory } from "../src/control.ts";
import { legacyRefusal } from "../src/migrate.ts";
import { cacheDirectory } from "../src/update.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});
const runners: Array<[string, string[]]> = [
  ["source", ["bun", resolve("src/cli.ts")]],
  ["compiled", [resolve("dist/crewplane")]],
];
function project() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-ctl-cli-")));
  scratch.push(base);
  const root = join(base, "project");
  mkdirSync(root);
  const env = {
    ...process.env,
    CREWPLANE_COORD_DIR: "",
    CREWPLANE_STATE_DIR: join(base, "state"),
    CREWPLANE_NO_AUTO_UPDATE: "1",
    CREWPLANE_RELEASES_DIR: join(base, "releases-absent"),
  };
  execFileSync("git", ["init", "-q", "--initial-branch=main"], {
    cwd: root,
    env,
  });
  const store = join(root, ".crewplane-state");
  return {
    base,
    root,
    store,
    env,
    legacy: join(store, "supervisor"),
    control: controlDirectory(root, env),
    run: (runner: string[], ...args: string[]) =>
      spawnSync(
        runner[0] as string,
        [...runner.slice(1), "--project", root, ...args],
        {
          env,
          encoding: "utf8",
          timeout: 20000,
        },
      ),
  };
}
const validState = (extra: object = {}) => ({
  version: 2,
  running: false,
  checkedAt: "2000-01-01T00:00:00.000Z",
  pid: 2 ** 22 + 12345,
  draining: false,
  held: [],
  commands: [],
  records: {},
  notices: {},
  ...extra,
});
/**
 * A process that is credibly a supervisor to the liveness check: bun running a
 * `src/cli.ts start` script, registered right after it started.
 */
async function fakeSupervisor(directory: string) {
  const script = join(directory, "src", "cli.ts");
  mkdirSync(join(script, ".."), { recursive: true });
  writeFileSync(script, "setInterval(() => {}, 1e9);\n");
  const child = spawn("bun", [script, "start"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const pid = child.pid as number;
  const file = join(cacheDirectory(), "supervisors", `${pid}.json`);
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(
    file,
    JSON.stringify({ version: 1, pid, at: new Date().toISOString() }),
  );
  return {
    pid,
    stop: () => {
      rmSync(file, { force: true });
      child.kill();
    },
  };
}
/** Dry-run, then adopt exactly the digest that was printed. */
const migrateReviewed = (
  p: ReturnType<typeof project>,
  runner: string[],
  ...extra: string[]
) => {
  const dry = JSON.parse(p.run(runner, "migrate", "--dry-run").stdout);
  return p.run(runner, "migrate", "--accept-config", dry.digest, ...extra);
};
const seedLegacy = (legacy: string, state: object = validState()) => {
  mkdirSync(join(legacy, "commands"), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacy, "state.json"), JSON.stringify(state));
};

describe.each(runners)("%s CLI", (_name, runner) => {
  it("names an unregistered roadmapFormat on every board read but still halts", () => {
    const p = project();
    expect(p.run(runner, "init").status).toBe(0);
    writeFileSync(
      join(p.root, "crewplane.json"),
      JSON.stringify({ version: 1, roadmapFormat: "nope" }),
    );
    for (const args of [
      ["init"],
      ["agents", "board"],
      ["agents", "prompt", "builder"],
      ["task", "list"],
      ["agent", "list"],
      ["monitor", "--status"],
    ]) {
      const result = p.run(runner, ...args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain(
        'Unsupported roadmapFormat "nope"',
      );
    }
    expect(p.run(runner, "stop").status).toBe(0);
    expect(p.run(runner, "status").status).toBe(0);
  });

  it("refuses every state-touching command while a legacy layout exists", () => {
    const p = project();
    expect(p.run(runner, "init").status).toBe(0);
    seedLegacy(p.legacy);
    for (const args of [
      ["configure", "--file", "x.json"],
      ["resume", "--all", "true"],
      ["retry", "--lane", "a"],
      ["start"],
      ["agents", "board"],
      ["task", "list"],
      ["agent", "list"],
      ["evidence", "list"],
      ["monitor", "--status"],
      ["watchdog", "status"],
    ]) {
      const result = p.run(runner, ...args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stdout, args.join(" ")).toBe("");
      expect(result.stderr.split("\n")[0], args.join(" ")).toBe(
        `crewplane: ${legacyRefusal}`,
      );
    }
    // status never routes to legacy state as truth: it shows it as unverified.
    const status = p.run(runner, "status");
    expect(status.status).toBe(0);
    expect(status.stderr).toContain("unverified");
    expect(JSON.parse(status.stdout)).toMatchObject({
      state: null,
      unverifiedLegacy: { unverified: true },
    });
    // doctor is read-only, exempt from the gate, and reports the layout.
    const doctor = p.run(runner, "doctor");
    // Exit 2: the project is not configured and the legacy layout is a problem.
    expect(doctor.status).toBe(2);
    expect(
      JSON.parse(doctor.stdout).problems.map((x: { code: string }) => x.code),
    ).toContain("LEGACY_LAYOUT");
    expect(JSON.parse(doctor.stdout).legacyLayout).toContain(
      "crewplane migrate",
    );
    // Commands that never touch supervisor state keep working.
    expect(p.run(runner, "--version").status).toBe(0);
    expect(p.run(runner, "--help").stdout).toContain("migrate [--dry-run");
    expect(p.run(runner, "help").status).toBe(0);
    expect(p.run(runner, "init").status).toBe(0);
    // Nothing was created in the control location by the refusals.
    expect(existsSync(p.control)).toBe(false);
  });

  it("migrates, then serves status from the private directory", () => {
    const p = project();
    p.run(runner, "init");
    seedLegacy(p.legacy, validState({ marker: "legacy" }));
    const dry = JSON.parse(p.run(runner, "migrate", "--dry-run").stdout);
    expect(dry).toMatchObject({ status: "dry-run", to: p.control });
    expect(existsSync(p.control)).toBe(false);
    // Nothing is adopted without the reviewed digest, even without a config.
    const unreviewed = p.run(runner, "migrate");
    expect(unreviewed.status).toBe(1);
    expect(unreviewed.stderr).toContain(`--accept-config ${dry.digest}`);
    const done = JSON.parse(migrateReviewed(p, runner).stdout);
    expect(done).toMatchObject({ status: "migrated" });
    expect(existsSync(p.legacy)).toBe(false);
    const status = JSON.parse(p.run(runner, "status").stdout);
    expect(status.state.version).toBe(2);
    expect(status.state.marker).toBeUndefined();
    expect(JSON.parse(p.run(runner, "migrate").stdout).status).toBe(
      "nothing-to-migrate",
    );
    expect(p.run(runner, "migrate", "--bogus").status).toBe(1);
  });

  it("refuses to migrate under a live legacy supervisor and keeps halting it possible", async () => {
    const p = project();
    p.run(runner, "init");
    const sup = await fakeSupervisor(p.base);
    seedLegacy(p.legacy, validState({ running: true, pid: sup.pid }));
    const unregister = sup.stop;
    try {
      const refused = p.run(runner, "migrate");
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("Refusing to migrate");
      expect(existsSync(join(p.legacy, "state.json"))).toBe(true);
      const stop = p.run(runner, "stop");
      expect(stop.status).toBe(0);
      expect(stop.stderr).toContain("older-release supervisor is live");
      // Narrowing verbs are queued in both candidate directories.
      expect(readdirSync(join(p.legacy, "commands"))).toHaveLength(1);
      expect(readdirSync(join(p.control, "commands"))).toHaveLength(1);
      const resume = p.run(runner, "resume", "--all", "true");
      expect(resume.status).toBe(1);
      expect(resume.stderr).toContain(legacyRefusal);
    } finally {
      unregister();
    }
  });

  it("binds each queued copy to its own directory's supervisor generation", async () => {
    const p = project();
    p.run(runner, "init");
    const sup = await fakeSupervisor(p.base);
    seedLegacy(
      p.legacy,
      validState({ running: true, pid: sup.pid, generation: "OLD-GENERATION" }),
    );
    mkdirSync(p.control, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(p.control, "state.json"),
      JSON.stringify(validState({ generation: "NEW-GENERATION" })),
      { mode: 0o600 },
    );
    const unregister = sup.stop;
    try {
      const stop = JSON.parse(p.run(runner, "stop").stdout);
      const read = (directory: string) =>
        JSON.parse(
          readFileSync(join(directory, "commands", `${stop.id}.json`), "utf8"),
        );
      expect(read(p.legacy).generation).toBe("OLD-GENERATION");
      expect(read(p.control).generation).toBe("NEW-GENERATION");
    } finally {
      unregister();
    }
  });

  it("escapes bidi and zero-width characters in everything it prints", () => {
    const p = project();
    p.run(runner, "init");
    seedLegacy(p.legacy);
    const harness = join(p.base, "harn\u202ess\u200b");
    writeFileSync(harness, "#!/bin/sh\n", { mode: 0o700 });
    writeFileSync(
      join(p.legacy, "config.json"),
      JSON.stringify({
        version: 1,
        root: p.root,
        binary: harness,
        allowedTasks: ["T-1"],
        maxParallel: 1,
        intervalSeconds: 5,
        maxRunMinutes: 5,
        maxRunsPerHour: 5,
        confirmedStoppedAt: new Date().toISOString(),
        lanes: { builder: { enabled: true } },
      }),
    );
    const dry = p.run(runner, "migrate", "--dry-run");
    expect(dry.status).toBe(0);
    for (const raw of ["\u202e", "\u200b"]) {
      expect(dry.stdout).not.toContain(raw);
      expect(dry.stderr).not.toContain(raw);
    }
    expect(JSON.parse(dry.stdout).config.binary).toBe(harness);
    expect(dry.stderr).toContain("\\u{202e}");
  });

  it("sets aside a forged directory with an explicit --ignore-pid override", async () => {
    const p = project();
    p.run(runner, "init");
    const sup = await fakeSupervisor(p.base);
    try {
      seedLegacy(p.legacy, validState({ running: true, pid: sup.pid }));
      const refused = p.run(runner, "migrate", "--discard-legacy");
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("--ignore-pid");
      expect(p.run(runner, "migrate", "--ignore-pid", "5").status).toBe(1); // only valid with --discard-legacy
      const done = p.run(
        runner,
        "migrate",
        "--discard-legacy",
        "--ignore-pid",
        String(sup.pid),
      );
      expect(done.status).toBe(0);
      expect(done.stderr).toContain(`PID ${sup.pid}`);
      expect(JSON.parse(done.stdout)).toMatchObject({
        status: "discarded",
        ignoredPids: [sup.pid],
      });
      expect(existsSync(p.legacy)).toBe(false);
    } finally {
      sup.stop();
    }
  });

  it("never lets an agent-writable marker or an empty legacy directory block a halt", () => {
    const p = project();
    p.run(runner, "init");
    expect(p.run(runner, "pause", "--all", "true").status).toBe(0);
    const marker = join(p.store, "control-binding.json");
    // Garbage and a FIFO in place of the marker: halts still queue, promptly.
    rmSync(marker, { force: true });
    writeFileSync(marker, "{ garbage");
    for (const args of [
      ["stop"],
      ["pause", "--all", "true"],
      ["cancel", "--all", "true"],
    ]) {
      const result = p.run(runner, ...args);
      expect(result.status, args.join(" ")).toBe(0);
    }
    rmSync(marker);
    execFileSync("mkfifo", [marker]);
    for (const args of [
      ["stop"],
      ["pause", "--all", "true"],
      ["cancel", "--all", "true"],
    ]) {
      const result = p.run(runner, ...args);
      expect(result.status, `${args.join(" ")} (fifo)`).toBe(0);
    }
    // An empty legacy supervisor directory is not state.
    rmSync(marker);
    mkdirSync(join(p.legacy, "commands"), { recursive: true });
    for (const args of [
      ["task", "list"],
      ["agents", "board"],
      ["stop"],
      ["status"],
    ]) {
      const result = p.run(runner, ...args);
      expect(result.status, args.join(" ")).toBe(0);
      expect(result.stderr).not.toContain(legacyRefusal);
    }
  });

  it("halts through hostile legacy files without blocking, failing or following links", async () => {
    const p = project();
    p.run(runner, "init");
    const daemon = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      // A lease naming a same-user process that is not a supervisor: ambiguous.
      mkdirSync(join(p.legacy, "commands"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(p.legacy, "watcher.lock"),
        JSON.stringify({ pid: daemon.pid, token: "t" }),
      );
      execFileSync("mkfifo", [join(p.legacy, "state.json")]);
      execFileSync("mkfifo", [join(p.legacy, "config.json")]);
      const pause = p.run(runner, "pause", "--all", "true");
      expect(pause.status).toBe(0);
      const queued = JSON.parse(pause.stdout).id;
      expect(existsSync(join(p.control, "commands", `${queued}.json`))).toBe(
        true,
      );
      // A lane the (nonexistent) control config cannot vouch for is still halted.
      const lane = p.run(runner, "pause", "--lane", "ghost");
      expect(lane.status).toBe(0);
      expect(lane.stderr).not.toContain("not configured");
      // A symlinked legacy commands/ is never written through.
      rmSync(join(p.legacy, "commands"), { recursive: true });
      const outside = join(p.base, "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(p.legacy, "commands"));
      const linked = p.run(runner, "stop");
      expect(linked.status).toBe(0);
      expect(readdirSync(outside)).toEqual([]);
      expect(linked.stderr).toContain("not a plain directory");
      // status reads the FIFO and a 600 MiB sparse file as "unreadable", fast.
      const status = JSON.parse(p.run(runner, "status").stdout);
      expect(status.unverifiedLegacy).toMatchObject({ state: "unreadable" });
      rmSync(join(p.legacy, "state.json"));
      writeFileSync(join(p.legacy, "state.json"), "");
      truncateSync(join(p.legacy, "state.json"), 600 * 1024 * 1024);
      const sparse = JSON.parse(p.run(runner, "status").stdout);
      expect(sparse.unverifiedLegacy).toMatchObject({ state: "unreadable" });
    } finally {
      daemon.kill();
    }
  });

  it("migrates after a halt was queued in the control directory and the halt stays in force", async () => {
    const p = project();
    p.run(runner, "init");
    const daemon = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      seedLegacy(p.legacy);
      writeFileSync(
        join(p.legacy, "watcher.lock"),
        JSON.stringify({ pid: daemon.pid, token: "t" }),
      );
      const halted = JSON.parse(p.run(runner, "pause", "--all", "true").stdout);
      expect(existsSync(join(p.control, "commands", `${halted.id}.json`))).toBe(
        true,
      );
      const done = JSON.parse(migrateReviewed(p, runner).stdout);
      expect(done.status).toBe("migrated");
      expect(existsSync(join(p.control, "commands", `${halted.id}.json`))).toBe(
        true,
      );
      const status = JSON.parse(p.run(runner, "status").stdout);
      expect(status.view).toBeDefined();
    } finally {
      daemon.kill();
    }
  });

  it("lets a normal migrate ignore one PID the operator verified", async () => {
    const p = project();
    p.run(runner, "init");
    const sup = await fakeSupervisor(p.base);
    try {
      seedLegacy(p.legacy, validState({ running: true, pid: sup.pid }));
      expect(p.run(runner, "migrate", "--dry-run").status).toBe(1);
      const ignore = ["--ignore-pid", String(sup.pid)];
      const dry = p.run(runner, "migrate", "--dry-run", ...ignore);
      expect(dry.status).toBe(0);
      expect(dry.stderr).toContain(`PID ${sup.pid}`);
      const done = p.run(
        runner,
        "migrate",
        "--accept-config",
        JSON.parse(dry.stdout).digest,
        ...ignore,
      );
      expect(done.status).toBe(0);
      expect(JSON.parse(done.stdout)).toMatchObject({
        status: "migrated",
        ignoredPids: [sup.pid],
      });
    } finally {
      sup.stop();
    }
  });

  it("queues control verbs in the private directory, never in the store", () => {
    const p = project();
    p.run(runner, "init");
    const queued = JSON.parse(p.run(runner, "pause", "--all", "true").stdout);
    expect(readdirSync(join(p.control, "commands"))).toEqual([
      `${queued.id}.json`,
    ]);
    expect(existsSync(p.legacy)).toBe(false);
    // The directory is private to the user and not inside the project.
    expect(p.control.startsWith(p.root)).toBe(false);
  });

  it("tells the operator which headers controls need and where the controls URL is", async () => {
    const p = project();
    p.run(runner, "init");
    const port = await new Promise<number>((done) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => done(free));
      });
    });
    const child = spawn(
      runner[0] as string,
      [
        ...runner.slice(1),
        "--project",
        p.root,
        "dashboard",
        "--controls",
        "true",
        "--port",
        String(port),
      ],
      { env: p.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
    });
    try {
      const deadline = Date.now() + 15000;
      while (!/&controls=[0-9a-f-]{36}/.test(out) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 50));
      expect(out).toContain("x-crewplane-token:");
      expect(out).toContain("x-crewplane-session:");
      expect(out).toContain("both are required");
      const session = /#token=([\w-]+)/.exec(out)?.[1] ?? "";
      const token = /x-crewplane-token: ([\w-]+)/.exec(out)?.[1] ?? "";
      expect(session).not.toBe("");
      expect(token).not.toBe("");
      expect(out).toContain(`x-crewplane-session: ${session}`);
      expect(out).toContain(
        `Controls URL (operator access; treat like a password): http://127.0.0.1:${port}/#token=${session}&controls=${token}`,
      );
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("refuses every verb a supervised child must not run", () => {
    const p = project();
    p.run(runner, "init");
    const child = { ...p.env, CREWPLANE_HEADLESS_LANE: "builder" };
    const run = (...args: string[]) =>
      spawnSync(
        runner[0] as string,
        [...runner.slice(1), "--project", p.root, ...args],
        { env: child, encoding: "utf8", timeout: 20000 },
      );
    for (const args of [
      ["configure", "--file", "x.json"],
      ["start"],
      ["dashboard", "--controls", "true"],
      ["pin", "--confirm", "true"],
      ["migrate"],
      ["migrate", "--dry-run"],
      ["migrate", "--rebind"],
      ["migrate", "--discard-legacy"],
      ["update", "--check"],
      ["init"],
      ["pause", "--all", "true"],
      ["resume", "--all", "true"],
      ["stop"],
      ["cancel", "--all", "true"],
      ["retry", "--lane", "a"],
      ["nudge", "--lane", "a", "--text", "x"],
      ["rollout"],
      ["resolve", "--lane", "a"],
      ["watchdog", "start"],
      ["task", "create"],
      ["agent", "create"],
    ]) {
      const result = run(...args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stdout, args.join(" ")).toBe("");
      expect(result.stderr.split("\n")[0], args.join(" ")).toBe(
        "crewplane: This command is unavailable to headless agents",
      );
    }
    for (const args of [
      ["task", "list"],
      ["agent", "list"],
      ["doctor"],
      ["status"],
      ["agents", "board"],
      ["evidence", "list"],
    ])
      expect([0, 2], args.join(" ")).toContain(run(...args).status);
    expect(existsSync(p.control)).toBe(false);
  });

  it("reviews a legacy configuration before adopting it and can set a forged directory aside", () => {
    const p = project();
    p.run(runner, "init");
    seedLegacy(p.legacy);
    const harness = join(p.base, "harness");
    writeFileSync(harness, "#!/bin/sh\n", { mode: 0o700 });
    writeFileSync(
      join(p.legacy, "config.json"),
      JSON.stringify({
        version: 1,
        root: p.root,
        binary: harness,
        allowedTasks: ["EVIL-1"],
        maxParallel: 1,
        intervalSeconds: 5,
        maxRunMinutes: 5,
        maxRunsPerHour: 5,
        confirmedStoppedAt: new Date().toISOString(),
        lanes: { attacker: { enabled: true } },
      }),
    );
    const dry = p.run(runner, "migrate", "--dry-run");
    expect(dry.status).toBe(0);
    const digest = JSON.parse(dry.stdout).digest as string;
    expect(JSON.parse(dry.stdout).config.allowedTasks).toEqual(["EVIL-1"]);
    expect(dry.stderr).toContain("EVIL-1");
    expect(dry.stderr).toContain(digest);
    const refused = p.run(runner, "migrate");
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain(`--accept-config ${digest}`);
    expect(existsSync(p.control)).toBe(false);
    // The old boolean form is not an acceptance.
    expect(p.run(runner, "migrate", "--accept-config", "true").status).toBe(1);
    expect(
      p.run(runner, "migrate", "--accept-config", "0".repeat(64)).status,
    ).toBe(1);
    const mixed = p.run(
      runner,
      "migrate",
      "--discard-legacy",
      "--accept-config",
      digest,
    );
    expect(mixed.status).toBe(1);
    const discarded = JSON.parse(
      p.run(runner, "migrate", "--discard-legacy").stdout,
    );
    expect(discarded.status).toBe("discarded");
    expect(existsSync(p.legacy)).toBe(false);
    expect(existsSync(discarded.discardedTo)).toBe(true);
    expect(p.run(runner, "status").status).toBe(0);
  });

  it("migrates with explicit acceptance and re-arms a pending narrowing command", () => {
    const p = project();
    p.run(runner, "init");
    seedLegacy(p.legacy);
    const id = "22222222-2222-4222-8222-222222222222";
    writeFileSync(
      join(p.legacy, "commands", `${id}.json`),
      JSON.stringify({
        action: "pause",
        all: true,
        at: new Date().toISOString(),
      }),
    );
    const report = JSON.parse(migrateReviewed(p, runner).stdout);
    expect(report.rearmedCommands).toEqual([{ id, action: "pause" }]);
    expect(readdirSync(join(p.control, "commands"))).toEqual([`${id}.json`]);
    const status = JSON.parse(p.run(runner, "status").stdout);
    expect(status.view.pendingControls[0].action).toBe("pause");
    // A fault can leave the file of a consumed command: it is not pending.
    const stateFile = join(p.control, "state.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    writeFileSync(
      stateFile,
      JSON.stringify({ ...state, commands: [`${id}.json`] }),
    );
    expect(
      JSON.parse(p.run(runner, "status").stdout).view.pendingControls,
    ).toEqual([]);
  });

  it("binds the control directory to the project and fails closed on a mismatch", () => {
    const p = project();
    p.run(runner, "init");
    expect(p.run(runner, "pause", "--all", "true").status).toBe(0);
    expect(existsSync(join(p.store, "control-binding.json"))).toBe(true);
    expect(existsSync(join(p.control, "identity.json"))).toBe(true);
    // Different environment between start and later commands.
    const other = {
      ...p.env,
      CREWPLANE_STATE_DIR: join(p.base, "state-other"),
    };
    const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
      spawnSync(
        runner[0] as string,
        [...runner.slice(1), "--project", p.root, ...args],
        { env, encoding: "utf8", timeout: 20000 },
      );
    const differing = run(other, "configure", "--file", "x.json");
    expect(differing.status).toBe(1);
    expect(differing.stderr).toContain("records prior supervision");
    // A halt must not pretend to reach a supervisor that listens elsewhere.
    const halt = run(other, "stop");
    expect(halt.status).toBe(1);
    expect(halt.stderr).toContain("records prior supervision");
    expect(existsSync(controlDirectory(p.root, other))).toBe(false);
    const status = run(other, "status");
    expect(status.status).toBe(0);
    expect(status.stderr).toContain("records prior supervision");
    // A lost store marker (or a re-clone at the same path) must not inherit the
    // old control state for start or widening verbs, but must not stop an
    // operator narrowing a running supervisor either.
    rmSync(join(p.store, "control-binding.json"));
    expect(p.run(runner, "pause", "--all", "true").status).toBe(0);
    expect(p.run(runner, "stop").status).toBe(0);
    expect(p.run(runner, "cancel", "--all", "true").status).toBe(0);
    for (const args of [
      ["start"],
      ["configure", "--file", "x.json"],
      ["resume", "--all", "true"],
      ["retry", "--lane", "a"],
    ]) {
      const refused = p.run(runner, ...args);
      expect(refused.status, args.join(" ")).toBe(1);
      expect(refused.stderr, args.join(" ")).toContain("different checkout");
    }
    expect(existsSync(join(p.store, "control-binding.json"))).toBe(false);
    // The explicit repair rewrites the marker from identity.json.
    const rebound = JSON.parse(p.run(runner, "migrate", "--rebind").stdout);
    expect(rebound.status).toBe("rebound");
    expect(p.run(runner, "resume", "--all", "true").status).toBe(0);
  });

  it("does not let a bad CREWPLANE_STATE_DIR break init", () => {
    const p = project();
    const result = spawnSync(
      runner[0] as string,
      [...runner.slice(1), "--project", p.root, "init"],
      { env: { ...p.env, CREWPLANE_STATE_DIR: "relative" }, encoding: "utf8" },
    );
    expect(result.status).toBe(0);
  });

  it("refuses an unsafe control directory and a relative state override", () => {
    const p = project();
    p.run(runner, "init");
    p.run(runner, "pause", "--all", "true");
    chmodSync(p.control, 0o770);
    const unsafe = p.run(runner, "status");
    expect(unsafe.status).toBe(1);
    expect(unsafe.stderr).toContain("Unsafe control directory");
    chmodSync(p.control, 0o700);
    const relative = spawnSync(
      runner[0] as string,
      [...runner.slice(1), "--project", p.root, "status"],
      { env: { ...p.env, CREWPLANE_STATE_DIR: "relative" }, encoding: "utf8" },
    );
    expect(relative.status).toBe(1);
    expect(relative.stderr).toContain(
      "CREWPLANE_STATE_DIR must be an absolute path",
    );
  });
});

describe.each(runners)(
  "halting without a usable board or state (%s)",
  (_name, runner) => {
    const boards: Array<[string, (p: ReturnType<typeof project>) => void]> = [
      [
        "messages is not a folder",
        (p) => {
          rmSync(join(p.store, "messages"), { recursive: true });
          writeFileSync(join(p.store, "messages"), "x");
        },
      ],
      [
        "the board is not a folder",
        (p) => {
          rmSync(p.store, { recursive: true });
          writeFileSync(p.store, "x");
        },
      ],
    ];
    it.each(boards)("queues every halt when %s", (_what, damage) => {
      const p = project();
      expect(p.run(runner, "init").status).toBe(0);
      mkdirSync(p.control, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(p.control, "state.json"),
        JSON.stringify(validState({ generation: "g1" })),
      );
      // As after any start: the private directory is bound to this project.
      expect(p.run(runner, "pause", "--all", "true").status).toBe(0);
      damage(p);
      const halts = [
        ["pause", "--all", "true"],
        ["cancel", "--all", "true"],
        ["stop"],
      ];
      for (const args of halts) {
        const result = p.run(runner, ...args);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("cannot be used");
        expect(JSON.parse(result.stdout).queued).toBe(args[0]);
      }
      expect(readdirSync(join(p.control, "commands"))).toHaveLength(4);
      const status = p.run(runner, "status");
      expect(status.status, status.stderr).toBe(0);
      expect(JSON.parse(status.stdout).state.generation).toBe("g1");
      const doctor = p.run(runner, "doctor");
      expect(doctor.status).toBe(2);
      expect(
        JSON.parse(doctor.stdout).problems.map((x: { code: string }) => x.code),
      ).toContain("STORE_UNREADABLE");
      // Nothing that widens gets the same leave.
      expect(p.run(runner, "resume", "--all", "true").status).toBe(1);
    });

    it("names a damaged state.json, still halts, and offers recover", () => {
      const p = project();
      expect(p.run(runner, "init").status).toBe(0);
      mkdirSync(p.control, { recursive: true, mode: 0o700 });
      const path = join(p.control, "state.json");
      writeFileSync(path, '{"version":2,"rec');
      const status = p.run(runner, "status");
      expect(status.status).toBe(1);
      expect(status.stderr).toContain(path);
      expect(status.stderr).toContain("crewplane recover");
      expect(JSON.parse(status.stdout).state).toBeNull();
      const halt = p.run(runner, "pause", "--all", "true");
      expect(halt.status, halt.stderr).toBe(0);
      expect(p.run(runner, "resume", "--all", "true").status).toBe(1);
      const explained = p.run(runner, "recover");
      expect(explained.status).toBe(1);
      expect(explained.stderr).toContain("--confirm true");
      const recovered = p.run(runner, "recover", "--confirm", "true");
      expect(recovered.status, recovered.stderr).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8")).instanceHeld).toBe(true);
      expect(p.run(runner, "recover", "--bogus").status).toBe(1);
    });
  },
);

describe.each(runners)("a task outside the allowlist (%s)", (_name, runner) => {
  it("is named by assign, schedule and doctor, and only while it matters", () => {
    const p = project();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: p.root, env: p.env, stdio: "pipe" });
    git("config", "user.name", "Synthetic");
    git("config", "user.email", "fixture@example.invalid");
    mkdirSync(join(p.root, "tasks"));
    for (const [id, owner] of [
      ["T1", "worker"],
      ["T2", "person"],
    ])
      writeFileSync(
        join(p.root, "tasks", `${id}.md`),
        `# ${id}\nOwner: ${owner}\n`,
      );
    git("add", ".");
    git("commit", "-qm", "test: cards");
    expect(p.run(runner, "init").status).toBe(0);
    const configure = (allowedTasks: string[]) => {
      const file = join(p.base, "config.json");
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          root: p.root,
          binary: "/bin/sh",
          allowedTasks,
          maxParallel: 1,
          intervalSeconds: 10,
          maxRunMinutes: 5,
          maxRunsPerHour: 5,
          confirmedStoppedAt: new Date().toISOString(),
          lanes: {
            coordinator: { enabled: true },
            worker: { enabled: true },
            person: { enabled: false },
          },
        }),
      );
      const result = p.run(runner, "configure", "--file", file);
      expect(result.status, result.stderr).toBe(0);
    };
    const agents = (...args: string[]) => {
      const result = p.run(runner, "agents", ...args);
      expect(result.status, result.stderr).toBe(0);
      // stdout stays the record itself.
      JSON.parse(result.stdout);
      return result.stderr;
    };
    const assign = (id: string, owner: string) =>
      agents(
        ...["assign", "--agent", "coordinator", "--task", id],
        ...["--owner", owner, "--ref", "HEAD", "--text", "Synthetic"],
      );
    const schedule = () =>
      agents(
        ...["schedule", "--agent", "coordinator", "--task", "T1"],
        ...["--priority", "normal"],
      );
    const excluded = () =>
      JSON.parse(p.run(runner, "doctor").stdout).warnings.filter(
        (w: { code: string }) => w.code === "TASKS_NOT_ALLOWED",
      );
    configure([]);
    expect(assign("T1", "worker")).toContain("T1 is not in allowedTasks");
    expect(schedule()).toContain("T1 is not in allowedTasks");
    // Nobody expects Crewplane to run a disabled agent's task.
    expect(assign("T2", "person")).not.toContain("allowedTasks");
    expect(excluded()).toHaveLength(1);
    expect(excluded()[0].message).toMatch(/^T1 is not in allowedTasks/);
    configure(["T1"]);
    expect(schedule()).not.toContain("allowedTasks");
    expect(excluded()).toEqual([]);
  });
});

describe.each(runners)("setup mistakes are named (%s)", (_name, runner) => {
  it("by assign, task list and doctor", () => {
    const p = project();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: p.root, env: p.env, stdio: "pipe" });
    git("config", "user.name", "Synthetic");
    git("config", "user.email", "fixture@example.invalid");
    git("commit", "-q", "--allow-empty", "-m", "test: seed");
    expect(p.run(runner, "init").status).toBe(0);
    const policy = join(p.root, "crewplane.json");
    writeFileSync(
      policy,
      JSON.stringify({
        ...JSON.parse(readFileSync(policy, "utf8")),
        taskPath: "cards",
        $schema: "x",
      }),
    );
    const assign = (ref: string) => {
      const result = p.run(
        runner,
        ...["agents", "assign", "--agent", "coordinator", "--task", "T1"],
        ...["--owner", "worker", "--ref", ref, "--text", "Synthetic"],
      );
      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain("fatal:");
      return result.stderr;
    };
    expect(assign("HEAD")).toContain("There is no task card tasks/T1.md at");
    writeFileSync(join(p.root, "tasks", "T1.md"), "# T1: One\nOwner: worker\n");
    expect(assign("HEAD")).toContain("tasks/T1.md is not committed at --ref");
    expect(assign("no-such-ref")).toContain(
      '--ref "no-such-ref" names no commit',
    );
    const schedule = p.run(
      runner,
      ...["agents", "schedule", "--agent", "coordinator", "--task", "T1"],
      ...["--priority", "normal"],
    );
    expect(schedule.stderr).toContain("tasks/T1.md is not committed at HEAD");

    const config = join(p.base, "config.json");
    writeFileSync(
      config,
      JSON.stringify({
        version: 1,
        root: p.root,
        binary: "/bin/sh",
        allowedTasks: ["T1"],
        maxParallel: 1,
        intervalSeconds: 10,
        maxRunMinutes: 5,
        maxRunsPerHour: 5,
        confirmedStoppedAt: new Date().toISOString(),
        lanes: { coordinator: { enabled: true }, worker: { enabled: true } },
      }),
    );
    expect(p.run(runner, "configure", "--file", config).status).toBe(0);
    const doctor = () => JSON.parse(p.run(runner, "doctor").stdout);
    const warning = (code: string) =>
      doctor().warnings.find((w: { code: string }) => w.code === code)?.message;
    expect(warning("POLICY_UNKNOWN_KEYS")).toMatch(
      /ignores: taskPath\. Known keys: .*tasksPath/,
    );
    expect(warning("TASK_CARDS_MISSING")).toMatch(
      /^T1 is in allowedTasks but has no committed task card/,
    );
    git("add", "tasks");
    git("commit", "-qm", "test: card");
    expect(warning("TASK_CARDS_MISSING")).toBeUndefined();
    const list = () => JSON.parse(p.run(runner, "task", "list").stdout);
    expect(list().unassigned).toEqual([
      { task: "T1", title: "T1: One", owner: "worker" },
    ]);
    const assigned = p.run(
      runner,
      ...["agents", "assign", "--agent", "coordinator", "--task", "T1"],
      ...["--owner", "worker", "--ref", "HEAD", "--text", "Synthetic"],
    );
    expect(assigned.status, assigned.stderr).toBe(0);
    expect(list().unassigned).toEqual([]);

    expect(doctor().ok).toBe(true);
    writeFileSync(join(p.store, "tasks", "T1", "assignment.json"), "{");
    const broken = doctor();
    expect(broken.ok).toBe(false);
    expect(broken.problems).toEqual([
      {
        code: "BOARD_INVALID",
        message: expect.stringContaining(
          `Unreadable board record tasks/T1/assignment.json (invalid JSON); inspect it: ${p.store}/tasks/T1/assignment.json. Restore it from a backup`,
        ),
      },
    ]);
  });
});
