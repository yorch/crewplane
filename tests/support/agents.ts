/** Shared fixtures for the src/engine/agents-*.test.ts files. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

export const script = fileURLToPath(
  new URL("../../src/engine/agents.ts", import.meta.url),
);

export const env = { ...process.env, CREWPLANE_COORD_DIR: "" };

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function cli(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  return { code: result.status, output: result.stdout, error: result.stderr };
}

export function ok(cwd: string, ...args: string[]) {
  const result = cli(cwd, ...args);
  expect(result.error).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.output);
}

export function race(
  cwd: string,
  ...args: string[]
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

export async function fixture(
  test: (f: {
    root: string;
    b: string;
    b2: string;
    dir: string;
  }) => void | Promise<void>,
) {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "crewplane-coord-test-")),
  );
  const root = join(dir, "repo"),
    b = join(dir, "B"),
    b2 = join(dir, "B2");
  try {
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n");
    writeFileSync(
      join(root, "tasks/P1-01.md"),
      "Owner lane: B.\nAllowed paths: example/**.\n",
    );
    writeFileSync(
      join(root, "tasks/P1-02.md"),
      "Owner lane: B.\nAllowed paths: example/**.\n",
    );
    // Other lanes, so peers can address them.
    writeFileSync(join(root, "tasks/P1-03.md"), "Owner lane: C.\n");
    writeFileSync(join(root, "tasks/P1-04.md"), "Owner lane: D.\n");
    git(root, "init", "-q", "--initial-branch=main");
    git(root, "config", "user.name", "Synthetic Test");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "add", ".");
    git(root, "commit", "-qm", "fixture baseline");
    git(root, "worktree", "add", "-qb", "worker-B", b);
    git(root, "worktree", "add", "-qb", "worker-B2", b2);
    await test({ root, b, b2, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function assign(root: string) {
  return ok(
    root,
    "assign",
    "--agent",
    "coordinator",
    "--task",
    "P1-01",
    "--owner",
    "B",
    "--ref",
    "HEAD",
    "--text",
    "Synthetic scoped assignment",
  );
}

export const claim = ["claim", "--agent", "B", "--task", "P1-01"];

export const ready = [
  "status",
  "--agent",
  "B",
  "--task",
  "P1-01",
  "--state",
  "ready",
  "--commit",
  "HEAD",
  "--text",
  "Synthetic handoff: checks recorded",
];

export const accept = [
  "accept",
  "--agent",
  "coordinator",
  "--task",
  "P1-01",
  "--commit",
  "HEAD",
  "--text",
  "Synthetic integration checks",
];

export function scope(root: string, task: string, paths: string[]) {
  return ok(
    root,
    "scope",
    "--agent",
    "coordinator",
    "--task",
    task,
    "--paths-json",
    JSON.stringify(paths),
  );
}

export function second(root: string, ref = "HEAD") {
  return cli(
    root,
    "assign",
    "--agent",
    "coordinator",
    "--task",
    "P1-02",
    "--owner",
    "B",
    "--ref",
    ref,
    "--text",
    "Independent synthetic slice",
  );
}

export const claimSecond = ["claim", "--agent", "B", "--task", "P1-02"];

export function revisionRequest(root: string, task = "P1-01") {
  return ok(
    root,
    "send",
    "--agent",
    "coordinator",
    "--to",
    "B",
    "--kind",
    "request",
    "--task",
    task,
    "--text",
    "Required synthetic review correction",
    "--commit",
    ok(root, "board").tasks.find(
      (entry: { task: string }) => entry.task === task,
    ).status.commit,
  );
}

export const working = [
  "status",
  "--agent",
  "B",
  "--task",
  "P1-01",
  "--state",
  "working",
  "--text",
  "Required revision",
];

/** Work in B, submit it, and return the frozen SHA. */
export function submit(b: string, file: string, content: string | Buffer) {
  mkdirSync(dirname(join(b, file)), { recursive: true });
  writeFileSync(join(b, file), content);
  git(b, "add", ".");
  git(b, "commit", "-qm", `feat(test): change ${file}`);
  return ok(b, ...ready);
}

export const reviewRequest = (root: string, commit: string) =>
  ok(
    root,
    "send",
    "--agent",
    "coordinator",
    "--to",
    "reviewer",
    "--kind",
    "request",
    "--task",
    "P1-01",
    "--commit",
    commit,
    "--text",
    "Review the exact submission",
  );

export const openIds = (root: string) =>
  ok(root, "board").unanswered.map((m: { id: string }) => m.id);
