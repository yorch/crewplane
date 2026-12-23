import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Config, State } from "../contracts.ts";
import { controlDirectory } from "../control.ts";
import { gitLocation, progress, serve } from "./supervisor.ts";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const temporary = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-progress-")));
  roots.push(root);
  return root;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
function repository(root: string, files: Record<string, string>) {
  git(root, "init", "-q", "--initial-branch=main");
  git(root, "config", "user.name", "Synthetic");
  git(root, "config", "user.email", "synthetic@example.invalid");
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(root, name), text);
  git(root, "add", ".");
  git(root, "commit", "-qm", "test: progress fixture");
}
const board = { tasks: [], messages: [] } as unknown as Parameters<
  typeof progress
>[0];
const fingerprint = (cwd: string) =>
  progress(board, cwd, { lane: "B", task: "T1" });

/** A program that records its environment, configured as every kind git may run. */
function plant(root: string, marker: string) {
  const program = `${marker}.sh`;
  writeFileSync(
    program,
    `#!/bin/sh\necho "ran token=$GITHUB_TOKEN" >> '${marker}'\ncat\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(root, ".git", "info", "attributes"),
    "* filter=x diff=x\n",
  );
  for (const name of [
    "core.fsmonitor",
    "filter.x.clean",
    "diff.x.textconv",
    "diff.external",
  ])
    git(root, "config", name, program);
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  writeFileSync(
    join(root, ".git", "hooks", "post-index-change"),
    `#!/bin/sh\necho hook >> '${marker}'\n`,
    { mode: 0o755 },
  );
}

it("runs no program named by the checkout's git configuration", async () => {
  const parent = temporary();
  const root = join(parent, "checkout");
  mkdirSync(root);
  repository(root, { "changed.txt": "one\n", "racy.txt": "same\n" });
  const marker = join(parent, "marker");
  // Newer than the index file: git re-reads the content to be sure.
  const future = new Date("2037-01-01T00:00:00Z");
  utimesSync(join(root, "racy.txt"), future, future);
  git(root, "update-index", "racy.txt");
  writeFileSync(join(root, "changed.txt"), "two\n");
  writeFileSync(join(root, "untracked.txt"), "three\n");
  plant(root, marker);
  // The trap is real: an ordinary status springs it.
  execFileSync("git", ["status", "--porcelain"], { cwd: root, stdio: "pipe" });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const before = await fingerprint(root);
  expect(existsSync(marker)).toBe(false);
  writeFileSync(join(root, "changed.txt"), "six\n");
  expect(await fingerprint(root)).not.toBe(before);
  expect(existsSync(marker)).toBe(false);
});

it("does not run a replaced repository's programs after a turn, nor lend them credentials", async () => {
  const parent = temporary();
  const root = join(parent, "project");
  mkdirSync(root);
  const marker = join(parent, "marker");
  const program = join(parent, "planted.sh");
  writeFileSync(
    program,
    `#!/bin/sh\necho "ran token=$GITHUB_TOKEN" >> '${marker}'\ncat\n`,
    { mode: 0o755 },
  );
  const binary = join(parent, "fake.mjs");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {renameSync,writeFileSync} from 'node:fs';
for await(const chunk of process.stdin){}
const git=(...args)=>execFileSync('git',args,{stdio:'pipe'});
renameSync('.git','.git-original');
git('init','-q');
git('config','user.name','S');git('config','user.email','s@example.invalid');
git('add','STATUS.md');git('commit','-qm','x');
writeFileSync('.git/info/attributes','* filter=x');
git('config','filter.x.clean',${JSON.stringify(program)});
git('config','core.fsmonitor',${JSON.stringify(program)});
writeFileSync('STATUS.md','changed');
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
writeFileSync(out,JSON.stringify({state:'ready',summary:'Synthetic'}));
`,
    { mode: 0o700 },
  );
  repository(root, {
    "STATUS.md": "Synthetic",
    ".gitignore": ".crewplane-state/\n",
  });
  const directory = controlDirectory(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const config: Config = {
    version: 1,
    root,
    binary,
    allowedTasks: [],
    maxParallel: 1,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 2,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: { coordinator: { enabled: true } },
  };
  writeFileSync(join(directory, "config.json"), JSON.stringify(config));
  vi.stubEnv("CREWPLANE_COORD_DIR", undefined);
  vi.stubEnv("GITHUB_TOKEN", "canary-not-real");
  const controller = new AbortController();
  const running = serve(config, directory, controller.signal);
  try {
    await vi.waitFor(
      async () => {
        const state = JSON.parse(
          await readFile(join(directory, "state.json"), "utf8"),
        ) as State;
        const record = state.records["coordinator:control"];
        expect(record?.finishedAt).toMatch(
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
        );
        expect(record?.status).toBe("idle");
      },
      { timeout: 10000, interval: 50 },
    );
  } finally {
    controller.abort();
    await running;
  }
  expect(existsSync(join(root, ".git-original"))).toBe(true);
  expect(existsSync(marker)).toBe(false);
}, 20000);

it("keeps reading the repository a turn started in when its .git is replaced", async () => {
  const parent = temporary();
  const root = join(parent, "project");
  const worktree = join(parent, "worktree");
  mkdirSync(root);
  repository(root, { "a.txt": "one\n" });
  git(root, "worktree", "add", "-q", "-b", "task", worktree);
  const location = gitLocation(worktree);
  const read = () =>
    progress(board, worktree, { lane: "B", task: "T1" }, undefined, location);
  const before = await read();
  rmSync(join(worktree, ".git"));
  repository(worktree, {});
  expect(gitLocation(worktree)).not.toEqual(location);
  expect(await read()).toBe(before);
});

it("sees a new commit behind an uncommitted change too large to diff", async () => {
  const root = temporary();
  repository(root, { "big.txt": "small\n", "code.txt": "one\n" });
  writeFileSync(join(root, "big.txt"), "x".repeat(18 * 1024 * 1024));
  const before = await fingerprint(root);
  expect(await fingerprint(root)).toBe(before);
  writeFileSync(join(root, "code.txt"), "two\n");
  git(root, "commit", "-qm", "feat: progress", "code.txt");
  const committed = await fingerprint(root);
  expect(committed).not.toBe(before);
  appendFileSync(join(root, "big.txt"), "more");
  expect(await fingerprint(root)).not.toBe(committed);
});

it("counts content, staging and mode changes as progress but not a rewrite of the same bytes", async () => {
  const root = temporary();
  repository(root, { "a.txt": "one\n", "b.txt": "one\n" });
  const clean = await fingerprint(root);
  const later = new Date(Date.now() + 5000);
  writeFileSync(join(root, "a.txt"), "one\n");
  utimesSync(join(root, "a.txt"), later, later);
  expect(await fingerprint(root)).toBe(clean);
  writeFileSync(join(root, "a.txt"), "one, edited\n");
  const edited = await fingerprint(root);
  expect(edited).not.toBe(clean);
  git(root, "add", "a.txt");
  const staged = await fingerprint(root);
  expect(staged).not.toBe(edited);
  execFileSync("chmod", ["+x", join(root, "b.txt")]);
  expect(await fingerprint(root)).not.toBe(staged);
});
