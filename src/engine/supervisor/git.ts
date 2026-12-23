import { execFileSync } from "node:child_process";
import { gitEnvironment, supervisorGitEnvironment } from "../../environment.ts";

export const git = (
  root: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
) => {
  // Creating a worktree checks out files like the operator's own git would:
  // hooks, filters and the credentials they may need stay available to it.
  const checkout = args[0] === "worktree";
  return execFileSync(
    "git",
    checkout
      ? args
      : [
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: checkout
        ? gitEnvironment()
        : { ...supervisorGitEnvironment(), ...env },
      timeout: checkout ? 120000 : 10000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
};

/** One bounded line naming the cause; git's own words when a git command failed. */
export const causeOf = (error: unknown, limit = 300) => {
  const { message, stderr } = (error ?? {}) as {
    message?: unknown;
    stderr?: unknown;
  };
  return String(stderr || message || "unknown cause")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, limit);
};

/**
 * The repository a turn starts in, resolved once before launch. Reading it back
 * by discovery after the turn would follow a `.git` the agent has replaced.
 */
export function gitLocation(cwd: string): NodeJS.ProcessEnv | null {
  try {
    const ask = (...args: string[]) =>
      git(cwd, ["rev-parse", "--path-format=absolute", ...args]);
    return {
      GIT_DIR: ask("--git-dir"),
      GIT_COMMON_DIR: ask("--git-common-dir"),
      GIT_WORK_TREE: ask("--show-toplevel"),
    };
  } catch {
    return null; // Review control may not be a Git checkout.
  }
}
