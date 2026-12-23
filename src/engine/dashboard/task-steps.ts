import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { gitEnvironment } from "../../environment.ts";
import { coordinatorOf, reviewersOf } from "../../project.ts";
import { cardOwner } from "../../task-card.ts";
import { readBounded } from "../board/records.ts";
import { overlaps, scopePaths } from "../board/scope.ts";
import type { SnapshotContext, snapshot } from "../read-model.ts";

/**
 * What a person can do next about a task, checked against the rules of
 * `agents assign` and `agents accept` so that the page never suggests a command
 * they would refuse. Read-only: git is only asked, and commits do not change,
 * so an answer about them is kept.
 */
type View = Pick<
  Awaited<ReturnType<typeof snapshot>>,
  "tasks" | "messages" | "unanswered"
>;
/**
 * How the submission can get into the main checkout:
 * - `merged`: it is there; only the acceptance is missing;
 * - `ff`: a fast-forward brings it in;
 * - `squash`: the main checkout moved on, but in other files;
 * - `rework`: the same files changed since, so its owner must bring it up to date;
 * - `rewritten`: its changes are there, in other commits;
 * - `unknown`: git could not tell.
 * `integrationBase` is what `agents accept` needs, null for its default.
 */
export interface Integration {
  how: "merged" | "ff" | "squash" | "rework" | "rewritten" | "unknown";
  strategy: "ff" | "squash";
  integrationBase: string | null;
}
export interface AcceptStep extends Integration {
  kind: "accept";
  coordinator: string;
  base: string;
  commit: string;
  /** Open review requests of this submission. */
  waiting: { id: string; reviewer: string }[];
  /** The latest answer to a review request of this very submission. */
  answered: { id: string; reviewer: string; at: string } | null;
}
export interface AssignStep {
  kind: "assign";
  coordinator: string;
  owner: string;
  /** Another open task of the owner, which must be accepted first. */
  busyWith: string | null;
  /** An open task whose published scope overlaps with this one's. */
  overlapsWith: string | null;
  /** Whose move it is: a coordinator that has yet to look at it comes first. */
  turn: "coordinator" | "operator";
}
export type TaskStep = AcceptStep | AssignStep;

const maxSteps = 50;
const maxScopeBytes = 65536;
const maxKept = 500;
const sha = /^[a-f0-9]{40}$/;
const kept = new Map<string, Promise<unknown>>();
/** Asks once; a failure is asked again. */
function once<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const known = kept.get(key);
  if (known) return known as Promise<T>;
  const answer = ask();
  kept.set(key, answer);
  answer.catch(() => kept.delete(key));
  for (const old of kept.keys()) {
    if (kept.size <= maxKept) break;
    kept.delete(old);
  }
  return answer;
}

const run = promisify(execFile);
const git = async (root: string, ...args: string[]) =>
  (
    await run("git", args, {
      cwd: root,
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout.trim();

const unknown: Integration = {
  how: "unknown",
  strategy: "ff",
  integrationBase: null,
};
/** The rules of `verifyIntegration` in board/integration.ts, asked beforehand. */
export async function integration(
  root: string,
  head: string,
  base: string,
  commit: string,
): Promise<Integration> {
  const within = async (ancestor: string, tip: string) => {
    try {
      await git(root, "merge-base", "--is-ancestor", ancestor, tip);
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return false;
      throw error;
    }
  };
  const lastMerge = (from: string, to: string) =>
    git(root, "rev-list", "--merges", "--max-count=1", `${from}..${to}`);
  const changes = (from: string, to: string) =>
    git(root, "diff-tree", "-r", "--raw", "-z", "--no-renames", from, to, "--");
  /** Path to the rest of its raw entry (modes, blobs and status). */
  const entries = (raw: string) => {
    const parts = raw.split("\0");
    const paths = new Map<string, string>();
    for (let i = 0; i + 1 < parts.length; i += 2)
      paths.set(parts[i + 1] ?? "", parts[i] ?? "");
    return paths;
  };
  if (!(await within(base, head))) return unknown;
  if (await within(commit, head)) {
    const merge = await lastMerge(base, head);
    if (!merge) return { ...unknown, how: "merged" };
    // Only linear history since the last merge can be accepted.
    return (await within(commit, merge))
      ? unknown
      : { how: "merged", strategy: "ff", integrationBase: merge };
  }
  if (await within(head, commit)) {
    if (!(await lastMerge(base, commit))) return { ...unknown, how: "ff" };
    return (await lastMerge(head, commit))
      ? { how: "squash", strategy: "squash", integrationBase: head }
      : { how: "ff", strategy: "ff", integrationBase: head };
  }
  const fork = await git(root, "merge-base", commit, head);
  const submitted = await changes(fork, commit);
  if (!submitted) return unknown;
  const theirs = entries(submitted);
  const ours = entries(await changes(fork, head));
  const shared = [...theirs.keys()].filter((path) => ours.has(path));
  if (!shared.length)
    return { how: "squash", strategy: "squash", integrationBase: head };
  // The same new content in every file: it was squashed or rebased already.
  const after = (entry: string | undefined) => entry?.split(" ")[3];
  if (
    shared.length === theirs.size &&
    shared.every((path) => after(theirs.get(path)) === after(ours.get(path)))
  ) {
    const parent = await git(root, "rev-parse", `${head}^`).catch(() => "");
    const single =
      parent &&
      !(await lastMerge(parent, head)) &&
      (await within(base, parent)) &&
      (await changes(await git(root, "merge-base", commit, parent), commit)) ===
        (await changes(parent, head));
    return {
      how: single ? "merged" : "rewritten",
      strategy: "squash",
      integrationBase: single ? parent : null,
    };
  }
  return { ...unknown, how: "rework" };
}

/** Owners named by the task cards committed at `head`, for the tasks asked. */
async function committedOwner(
  root: string,
  head: string,
  tasksPath: string,
  id: string,
) {
  return once(`card\0${root}\0${head}\0${tasksPath}/${id}`, async () => {
    try {
      return cardOwner(
        await git(root, "show", `${head}:${tasksPath}/${id}.md`),
      );
    } catch {
      return null; // Not committed there.
    }
  });
}

/** What `agents accept` and the reviews say about one submitted task. */
async function acceptStep(
  root: string,
  head: string,
  coordinator: string,
  reviewers: string[],
  view: View,
  task: View["tasks"][number],
): Promise<AcceptStep | null> {
  const base = task.live?.assignment.baseCommit;
  const commit = task.live?.status?.commit;
  if (!base || !commit || !sha.test(base) || !sha.test(commit)) return null;
  const pinned = (m: View["messages"][number] | undefined) =>
    m?.kind === "request" &&
    m.task === task.id &&
    m.reviewCommit === commit &&
    reviewers.includes(m.to);
  const requests = new Set(view.messages.filter(pinned).map((m) => m.id));
  const answer = view.messages
    .filter(
      (m) =>
        m?.kind === "answer" &&
        reviewers.includes(m.from) &&
        typeof m.replyTo === "string" &&
        requests.has(m.replyTo),
    )
    .sort((a, b) => b.at.localeCompare(a.at))[0];
  const result = await once(`merge\0${root}\0${head}\0${base}\0${commit}`, () =>
    integration(root, head, base, commit),
  ).catch(() => unknown);
  return {
    kind: "accept",
    coordinator,
    base,
    commit,
    waiting: view.unanswered
      .filter(pinned)
      .slice(0, 10)
      .map((m) => ({ id: m.id, reviewer: m.to })),
    answered: answer
      ? { id: answer.id, reviewer: answer.from, at: answer.at }
      : null,
    ...result,
  };
}

/** A task's published paths; null without a scope that could be read. */
async function publishedScope(store: string, id: string) {
  try {
    const path = join(store, "tasks", id, "scope.json");
    return scopePaths(JSON.parse(await readBounded(path, maxScopeBytes)).paths);
  } catch {
    return null;
  }
}
/**
 * What makes `agents assign` refuse the task: its owner has another open task,
 * unless that is submitted and both scopes are known to be apart, or its scope
 * overlaps with that of somebody else's open task.
 */
async function assignmentBlockers(
  id: string,
  owner: string,
  view: View,
  { store, taskOwners }: SnapshotContext,
): Promise<Pick<AssignStep, "busyWith" | "overlapsWith">> {
  const mine = await publishedScope(store, id);
  for (const [other, lane] of taskOwners ?? []) {
    if (other === id) continue;
    const ready =
      view.tasks.find((t) => t.id === other)?.live?.status?.state === "ready";
    if (lane === owner && !ready)
      return { busyWith: other, overlapsWith: null };
    const theirs = mine && (await publishedScope(store, other));
    if (mine && theirs) {
      if (overlaps(mine, theirs))
        return { busyWith: null, overlapsWith: other };
    } else if (lane === owner) return { busyWith: other, overlapsWith: null };
  }
  return { busyWith: null, overlapsWith: null };
}

/** The next step of submitted tasks and of allowed ones nobody was given. */
export async function taskSteps(
  root: string,
  view: View,
  context: SnapshotContext,
): Promise<Record<string, TaskStep>> {
  const { configured, policy, runtime } = context;
  // The board's commands go by the committed policy.
  const coordinator = coordinatorOf(policy);
  const reviewers = reviewersOf(policy);
  const steps: Record<string, TaskStep> = {};
  const submitted = view.tasks
    .filter((task) => task.state === "review")
    .slice(0, maxSteps);
  const open = view.tasks
    .filter(
      (task) =>
        task.state === "todo" &&
        !task.live &&
        task.allowed === true &&
        !task.documentedStatus.startsWith("planning placeholder"),
    )
    .slice(0, maxSteps);
  if (!submitted.length && !open.length) return steps;
  const head = await git(root, "rev-parse", "HEAD").catch(() => "");
  if (!sha.test(head)) return steps;
  for (const task of submitted) {
    const step = await acceptStep(
      root,
      head,
      coordinator,
      reviewers,
      view,
      task,
    );
    if (step) steps[task.id] = step;
  }
  const planning = runtime?.planning;
  // It is told about every new card; once it has seen this one and left it,
  // or when none is enabled, the move is the operator's.
  const seen = (id: string) =>
    planning?.needed === false &&
    Array.isArray(planning.taskIds) &&
    planning.taskIds.includes(id);
  for (const task of open) {
    const owner = await committedOwner(root, head, policy.tasksPath, task.id);
    if (
      !owner ||
      reviewers.includes(owner) ||
      !configured?.lanes[owner]?.enabled
    )
      continue;
    const blocked = await assignmentBlockers(task.id, owner, view, context);
    steps[task.id] = {
      kind: "assign",
      coordinator,
      owner,
      ...blocked,
      turn:
        !configured.lanes[coordinator]?.enabled || seen(task.id)
          ? "operator"
          : "coordinator",
    };
  }
  return steps;
}
