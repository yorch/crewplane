/** Git reads the board commands rely on; none of them changes the repository. */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitEnvironment } from "../../environment.ts";
import type { Context } from "./context.ts";

const maxGitOutput = 64 * 1024 * 1024;
export function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: maxGitOutput,
  }).trim();
}
/** The commit a ref names, or an error that says what to pass instead. */
export function commitOf(ref: string, cwd: string) {
  try {
    return git(
      ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
      cwd,
    );
  } catch {
    throw new Error(
      `--ref ${JSON.stringify(ref.slice(0, 100))} names no commit in this repository; pass a commit, branch or HEAD`,
    );
  }
}
export function isAncestor(ancestor: string, commit: string, cwd: string) {
  try {
    git(["merge-base", "--is-ancestor", ancestor, commit], cwd);
    return true;
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 1)
      return false;
    throw error;
  }
}
export function mergeBase(left: string, right: string, cwd: string) {
  try {
    return git(["merge-base", left, right], cwd);
  } catch {
    return null;
  }
}
/** A task card as committed, or an error that says how to get one there. */
export function committedCard(
  ctx: Context,
  commit: string,
  id: string,
  label: string,
) {
  const path = `${ctx.policy.tasksPath}/${id}.md`;
  try {
    return git(["show", `${commit}:${path}`], ctx.root);
  } catch {
    throw new Error(
      existsSync(join(ctx.root, path))
        ? `The task card ${path} is not committed at ${label}; commit it, then use a commit that contains it`
        : `There is no task card ${path} at ${label}; write it, commit it, then try again`,
    );
  }
}
