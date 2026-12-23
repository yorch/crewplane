import { spawn } from "node:child_process";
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
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { installConfig, stoppedProblem } from "./install.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});
function target() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-install-")));
  scratch.push(base);
  const bin = join(base, "codex");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  const directory = join(base, "control");
  const store = join(base, "store");
  mkdirSync(store);
  const value = {
    version: 1,
    binary: bin,
    allowedTasks: ["T-1"],
    maxParallel: 1,
    intervalSeconds: 10,
    maxRunMinutes: 5,
    maxRunsPerHour: 5,
    confirmedStoppedAt: "2026-11-08T00:00:00.000Z",
    lanes: { captain: { enabled: true } },
  };
  return {
    base,
    directory,
    value,
    target: {
      root: base,
      policy: { coordinator: "captain", reviewers: [], reviewerRoles: {} },
      store,
      directory,
      identity: { primaryRoot: base, gitCommon: join(base, ".git") },
    },
  };
}
/** A recorded child that is alive and ours, while `running` is false. */
const liveChild = (directory: string) =>
  writeFileSync(
    join(directory, "state.json"),
    JSON.stringify({
      running: false,
      records: { r: { lane: "captain", status: "running", pid: process.pid } },
    }),
  );

it("setup's install refuses on supervisor liveness inside the lock; configure's does not", async () => {
  const t = target();
  await installConfig(t.value, t.target);
  const before = readFileSync(join(t.directory, "config.json"), "utf8");
  liveChild(t.directory);
  await expect(
    installConfig(t.value, t.target, { requireStopped: true }),
  ).rejects.toThrow(/Stop and inspect the existing supervisor.*is alive/);
  expect(readFileSync(join(t.directory, "config.json"), "utf8")).toBe(before);
  // configure keeps its documented behaviour: only the recorded flag counts.
  await expect(installConfig(t.value, t.target)).resolves.toBeDefined();
});

it("stoppedProblem reports the running flag and live evidence, and nothing otherwise", async () => {
  const t = target();
  mkdirSync(t.directory);
  expect(await stoppedProblem(t.directory)).toBeNull();
  writeFileSync(join(t.directory, "state.json"), '{"running":true}');
  expect(await stoppedProblem(t.directory)).toMatch(
    /control state says a supervisor is running/,
  );
  liveChild(t.directory);
  expect(await stoppedProblem(t.directory)).toMatch(/appears to be live/);
  writeFileSync(join(t.directory, "state.json"), "{broken");
  await expect(stoppedProblem(t.directory)).rejects.toThrow(
    /Invalid private state/,
  );
});

const deadPid = 2 ** 22 + 12345;
const setAsideFiles = (directory: string) =>
  readdirSync(directory).filter((name) => name.includes(".unreadable-"));

it("sets an unreadable configuration aside, and overwrites a readable one", async () => {
  const t = target();
  await installConfig(t.value, t.target, { requireStopped: true });
  await installConfig(t.value, t.target, { requireStopped: true });
  expect(setAsideFiles(t.directory)).toEqual([]);
  writeFileSync(join(t.directory, "config.json"), '{"version":1,"lan');
  await installConfig(t.value, t.target, { requireStopped: true });
  const [aside = "", ...others] = setAsideFiles(t.directory);
  expect(others).toEqual([]);
  expect(aside).toMatch(/^config\.json\.unreadable-/);
  expect(readFileSync(join(t.directory, aside), "utf8")).toBe(
    '{"version":1,"lan',
  );
  expect(
    JSON.parse(readFileSync(join(t.directory, "config.json"), "utf8")),
  ).toMatchObject({ allowedTasks: ["T-1"] });
});

it("goes on after a killed supervisor only when the configuration is unreadable and no agent is left", async () => {
  const t = target();
  await installConfig(t.value, t.target);
  const path = join(t.directory, "config.json");
  const valid = readFileSync(path, "utf8");
  const killed = (pid: number, records: object = {}) =>
    writeFileSync(
      join(t.directory, "state.json"),
      JSON.stringify({
        version: 2,
        running: true,
        checkedAt: new Date().toISOString(),
        pid,
        draining: false,
        held: [],
        commands: [],
        notices: {},
        records,
      }),
    );
  const install = () =>
    installConfig(t.value, t.target, { requireStopped: true });
  killed(deadPid);
  await expect(install()).rejects.toThrow(/Stop and inspect/);
  expect(await stoppedProblem(t.directory)).toMatch(/is running/);
  writeFileSync(path, "{");
  // A process that may be the supervisor, or an agent of it, still counts.
  killed(process.pid);
  await expect(install()).rejects.toThrow(/Stop and inspect/);
  const agent = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  try {
    killed(deadPid, {
      r: {
        key: "r",
        lane: "captain",
        task: null,
        cwd: "",
        status: "running",
        reason: "",
        seen: [],
        runs: [],
        noProgress: 0,
        inputTokens: 0,
        outputTokens: 0,
        pid: agent.pid,
        processGroupId: agent.pid,
      },
    });
    await expect(install()).rejects.toThrow(/Stop and inspect/);
    expect(await stoppedProblem(t.directory)).toMatch(/is running/);
  } finally {
    agent.kill("SIGKILL");
  }
  expect(readFileSync(path, "utf8")).toBe("{");
  killed(deadPid);
  expect(await stoppedProblem(t.directory)).toBeNull();
  await install();
  expect(readFileSync(path, "utf8")).toBe(valid);
});
