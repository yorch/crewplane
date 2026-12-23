import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { snapshot } from "../../board.ts";
import type { Config, Work } from "../../contracts.ts";
import { sha256Json } from "../../hash.ts";
import { durableMkdir } from "../../io.ts";
import { coordinatorOf, reviewersOf } from "../../project.ts";
import { git } from "./git.ts";

type Board = Awaited<ReturnType<typeof snapshot>>;

/** The directory a run works in, created and checked against its claim. */
export async function workdir(work: Work, board: Board, config: Config) {
  if (work.lane === coordinatorOf(config)) return config.root;
  if (reviewersOf(config).includes(work.lane)) {
    const path = join(
      config.root,
      `.crewplane-local/headless/control/${work.lane}`,
    );
    await durableMkdir(path, { root: config.root });
    return path;
  }
  const task = board.tasks.find((t) => t.id === work.task);
  const live = task?.live;
  if (!live || live.assignment.owner !== work.lane)
    throw new Error("Assignment changed");
  const common = git(config.root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (live.claim) {
    if (!existsSync(live.claim.worktree))
      throw new Error(
        `the claimed worktree is gone: ${live.claim.worktree}. Restore it on its branch (git worktree prune, then git worktree add), then retry`,
      );
    if (
      live.claim.worktree === config.root ||
      git(live.claim.worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]) !== common ||
      git(live.claim.worktree, ["branch", "--show-current"]) !==
        live.claim.branch
    )
      throw new Error("Claim/worktree mismatch; inspect before resuming");
    git(live.claim.worktree, [
      "merge-base",
      "--is-ancestor",
      live.assignment.baseCommit,
      "HEAD",
    ]);
    return live.claim.worktree;
  }
  const suffix = sha256Json(work.key).slice(0, 8);
  const name = `${work.lane}-${work.task}-${suffix}`;
  const path = join(config.root, ".crewplane-local/headless/worktrees", name);
  const branch = `headless/${name}`;
  if (!existsSync(path)) {
    await durableMkdir(dirname(path), { root: config.root });
    let existingBranch = false;
    try {
      git(config.root, ["show-ref", "--verify", `refs/heads/${branch}`]);
      existingBranch = true;
    } catch {
      /* first setup */
    }
    if (existingBranch) {
      git(config.root, [
        "merge-base",
        "--is-ancestor",
        live.assignment.baseCommit,
        branch,
      ]);
      git(config.root, ["worktree", "add", path, branch]);
    } else
      git(config.root, [
        "worktree",
        "add",
        "-b",
        branch,
        path,
        live.assignment.baseCommit,
      ]);
  } else if (
    git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) !==
      common ||
    git(path, ["branch", "--show-current"]) !== branch
  )
    throw new Error("Existing headless worktree collision");
  return path;
}
