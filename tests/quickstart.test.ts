import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { assignCommand } from "../src/project.ts";

// The quick start in docs/USAGE.md is run as written, against a fake harness
// that is never launched, so it cannot drift from what the commands accept.
const scratch: string[] = [];
afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});
const quickstart = (block = 0) => {
  const section = readFileSync(resolve("docs/USAGE.md"), "utf8")
    .split(/^## /m)
    .find((part) => part.startsWith("Quick start\n"));
  const blocks = [...(section ?? "").matchAll(/```sh\n([\s\S]*?)```/g)];
  const script = blocks[block]?.[1] ?? "";
  expect(script).toContain(block ? "agents accept" : "crewplane init");
  return script;
};

it("takes a new repository to an assigned, allowed task", () => {
  // Not under a world-writable directory: setup refuses such a binary.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-quick-")));
  scratch.push(base);
  const root = join(base, "project"),
    bin = join(base, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  const source = resolve("src/cli.ts");
  const compiled = resolve("dist/crewplane");
  const runner = existsSync(compiled)
    ? `exec "${compiled}" "$@"`
    : `exec bun "${source}" "$@"`;
  writeFileSync(join(bin, "crewplane"), `#!/bin/sh\n${runner}\n`);
  chmodSync(join(bin, "crewplane"), 0o700);
  const lines = quickstart().split("\n");
  // The two steps a script cannot take: the interactive wizard, answered here
  // with its flags, and the supervisor, which would launch the harness.
  const init = spawnSync("sh", ["-e", "-c", "git init -q\ncrewplane init"], {
    cwd: root,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: base,
      CREWPLANE_STATE_DIR: join(base, "state"),
      CREWPLANE_CACHE_DIR: join(base, "cache"),
      CREWPLANE_NO_AUTO_UPDATE: "1",
    },
    encoding: "utf8",
  });
  expect(JSON.parse(init.stdout).next).toContain(
    assignCommand("coordinator", "T1", "implementer"),
  );
  const script = lines
    .map((line) =>
      line === "crewplane setup"
        ? "crewplane setup --non-interactive true --template codex --binary /bin/sh --tasks T1 --confirm-stopped true --install true"
        : line === "crewplane start"
          ? ""
          : line,
    )
    .join("\n");
  expect(script).not.toBe(lines.join("\n"));
  // `init` and the wizard print the same command the guide runs.
  expect(lines).toContain(assignCommand("coordinator", "T1", "implementer"));
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: base,
    CREWPLANE_STATE_DIR: join(base, "state"),
    CREWPLANE_CACHE_DIR: join(base, "cache"),
    CREWPLANE_NO_AUTO_UPDATE: "1",
    GIT_AUTHOR_NAME: "Synthetic",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Synthetic",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = spawnSync("sh", ["-e", "-c", `git init -q\n${script}`], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 60000,
  });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).not.toContain("allowedTasks");
  const doctor = JSON.parse(
    run.stdout.slice(run.stdout.lastIndexOf('{\n  "version": 1,\n  "ok"')),
  );
  expect(doctor.ok).toBe(true);
  expect(doctor.warnings.map((w: { code: string }) => w.code)).toEqual([
    // The guide says to add AGENTS.md; nothing else may be wrong.
    "INSTRUCTIONS_GLOBAL_UNAVAILABLE",
  ]);

  // What the implementer does on its own branch, without a harness.
  const agent = spawnSync(
    "sh",
    [
      "-e",
      "-c",
      `git worktree add -q -b headless/implementer-T1-0a1b2c3d ../work
cd ../work
crewplane agents claim --agent implementer --task T1
echo "A small project." > README.md
git add README.md
git commit -qm "docs: describe the project"
crewplane agents status --agent implementer --task T1 --state ready --commit HEAD --text done`,
    ],
    { cwd: root, env, encoding: "utf8", timeout: 60000 },
  );
  expect(agent.status, agent.stderr).toBe(0);
  // Accepting before the merge says what to do first.
  for (const commit of ["HEAD", "headless/implementer-T1-0a1b2c3d"]) {
    const early = spawnSync(
      "crewplane",
      ["agents", "accept", "--agent", "coordinator", "--task", "T1"].concat([
        "--commit",
        commit,
        "--text",
        "too early",
      ]),
      { cwd: root, env, encoding: "utf8" },
    );
    expect(early.status).not.toBe(0);
    expect(early.stderr).toMatch(
      /Merge the submitted commit into your current branch first \(git merge --ff-only [0-9a-f]{40},.*--commit HEAD/,
    );
  }
  const finish = spawnSync("sh", ["-e", "-c", quickstart(1)], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 60000,
  });
  expect(finish.status, finish.stderr).toBe(0);
  expect(readFileSync(join(root, "README.md"), "utf8")).toBe(
    "A small project.\n",
  );
  const board = spawnSync("crewplane", ["task", "list"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  expect(JSON.parse(board.stdout).tasks[0].accepted).toMatchObject({
    task: "T1",
    strategy: "ff",
  });
}, 90000);
