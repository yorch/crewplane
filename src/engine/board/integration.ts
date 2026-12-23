/** How work leaves the board: accept and release. */

import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { durableMkdir, syncDirectory } from "../../io.ts";
import { coordinatorOf } from "../../project.ts";
import {
  type AssignedCall,
  type Context,
  controlState,
  runRecords,
} from "./context.ts";
import { git, isAncestor, mergeBase } from "./git.ts";
import { closeRequests, messages, send } from "./messages.ts";
import { text } from "./options.ts";
import {
  findAccepted,
  findStatus,
  put,
  storedCommit,
  taskPath,
  withWarnings,
} from "./records.ts";
import { scopeWarnings } from "./scope.ts";
import { ensure, oneOf } from "./values.ts";

/** What to do about work that is not in the integration branch yet. */
const mergeFirst = (submitted: string) =>
  `Merge the submitted commit into your current branch first (git merge --ff-only ${submitted}, or rebase or squash and pass --strategy), then run accept again with --commit HEAD`;
function verifyFastForward(ctx: Context, range: Integration) {
  const { assignedBase, submitted, integrationBase, commit } = range;
  ensure(
    isAncestor(submitted, commit, ctx.root),
    `Integration HEAD does not contain the ready handoff. ${mergeFirst(submitted)}`,
  );
  // A base that already holds the submission would leave the merge check
  // before this nothing to look at. Only an empty submission may look like that.
  ensure(
    !isAncestor(submitted, integrationBase, ctx.root) ||
      isAncestor(submitted, assignedBase, ctx.root),
    "Integration base already contains the ready handoff; use the base before integration",
  );
}
/** A rebase or squash must bring in exactly the submitted changes. */
function verifyRewritten(ctx: Context, range: Integration, squash: boolean) {
  const { submitted, integrationBase, commit } = range;
  const sourceBase = git(["merge-base", submitted, integrationBase], ctx.root);
  // Modes, full blob ids and paths identify a change as exactly as a
  // binary patch does, without holding its content in memory.
  const diff = (base: string, tip: string) =>
    git(
      ["diff-tree", "-r", "--raw", "-z", "--no-renames", base, tip, "--"],
      ctx.root,
    );
  const sourceDiff = diff(sourceBase, submitted);
  ensure(
    sourceDiff && sourceDiff === diff(integrationBase, commit),
    "Integrated changes differ from ready handoff; refresh and review handoff",
  );
  if (squash)
    ensure(
      git(
        ["rev-list", "--count", `${integrationBase}..${commit}`],
        ctx.root,
      ) === "1",
      "Squash integration requires one resulting commit",
    );
}
/** The commits an acceptance is checked against. */
interface Integration {
  assignedBase: string;
  submitted: string;
  integrationBase: string;
  commit: string;
}
function verifyIntegration(
  ctx: Context,
  range: Integration,
  strategy: "ff" | "rebase" | "squash",
) {
  const { assignedBase, integrationBase, commit } = range;
  git(["merge-base", "--is-ancestor", assignedBase, integrationBase], ctx.root);
  git(["merge-base", "--is-ancestor", integrationBase, commit], ctx.root);
  ensure(
    git(["rev-list", "--merges", `${integrationBase}..${commit}`], ctx.root) ===
      "",
    "Integration must not introduce merge commits",
  );
  if (strategy === "ff") verifyFastForward(ctx, range);
  else verifyRewritten(ctx, range, strategy === "squash");
  ensure(
    git(["status", "--porcelain"], ctx.root) === "",
    "Integration worktree must be clean",
  );
}
export async function accept({ ctx, o, agent, id, assignment }: AssignedCall) {
  const primaryHead = git(["rev-parse", "HEAD"], ctx.primary);
  ensure(
    git(["rev-parse", "HEAD"], ctx.root) === primaryHead,
    "Acceptance requires the current primary integration HEAD, not an unintegrated worktree tip",
  );
  ensure(
    agent === coordinatorOf(ctx.policy),
    "Only the coordinator accepts integration",
  );
  const status = await findStatus(ctx, id);
  ensure(
    status?.state === "ready" && status.commit,
    "Task must be ready with a handoff commit",
  );
  ensure(o.commit, "Acceptance requires --commit integration-SHA");
  const commit = git(
    ["rev-parse", "--verify", `${o.commit}^{commit}`],
    ctx.root,
  );
  ensure(
    commit === git(["rev-parse", "HEAD"], ctx.root),
    `Accept current integration HEAD only. ${mergeFirst(String(status.commit))}`,
  );
  const strategy = o.strategy || "ff";
  ensure(
    oneOf(["ff", "rebase", "squash"], strategy),
    "Unknown integration strategy",
  );
  ensure(
    strategy === "ff" || o["integration-base"],
    "Rewritten integration requires --integration-base before integration",
  );
  const assignedBase = storedCommit(
    ctx,
    id,
    "assignment.json",
    assignment.baseCommit,
  );
  const submitted = storedCommit(ctx, id, "status.json", status.commit);
  const integrationBase = git(
    [
      "rev-parse",
      "--verify",
      `${o["integration-base"] || assignedBase}^{commit}`,
    ],
    ctx.root,
  );
  verifyIntegration(
    ctx,
    { assignedBase, submitted, integrationBase, commit },
    strategy,
  );
  const accepted = {
    agent,
    task: id,
    commit,
    sourceCommit: submitted,
    strategy,
    integrationBase,
    at: new Date().toISOString(),
    text: await text(o, ctx.cwd),
  };
  const warnings = await scopeWarnings(
    ctx,
    id,
    mergeBase(submitted, integrationBase, ctx.root) ?? assignedBase,
    submitted,
  );
  const all = await messages(ctx);
  await put(ctx, taskPath(ctx, id, "accepted.json"), accepted, true);
  await closeRequests(
    ctx,
    all,
    id,
    assignment,
    () => true,
    () =>
      `Closed by coordinator acceptance of ${submitted}. No review is inferred.`,
  );
  return withWarnings(accepted, warnings);
}
export async function release({ ctx, o, agent, id, assignment }: AssignedCall) {
  ensure(
    agent === coordinatorOf(ctx.policy),
    "Only the coordinator releases abandoned work",
  );
  ensure(
    !(await findAccepted(ctx, id)),
    "Accepted work needs a new task, not release",
  );
  const runtime = await controlState(ctx);
  ensure(
    !runRecords(runtime).some(
      (r) =>
        r.task === id &&
        (r.status === "running" ||
          r.pid ||
          r.processGroupId ||
          r.cleanupUnverified),
    ),
    "Cannot release task with a running native record or retained native ownership",
  );
  const note = await text(o, ctx.cwd);
  await closeRequests(
    ctx,
    await messages(ctx),
    id,
    assignment,
    () => true,
    (request) =>
      `Closed by coordinator release of assignment ${request.assignmentId}. No task completion or review is inferred. ${note}`,
  );
  const archive = join(ctx.store, "archive", `${id}-${randomUUID()}`);
  await durableMkdir(dirname(archive), { root: ctx.store });
  await rename(dirname(taskPath(ctx, id, "assignment.json")), archive);
  await syncDirectory(join(ctx.store, "tasks"));
  await syncDirectory(dirname(archive));
  await send(ctx, {
    from: agent,
    to: "all",
    kind: "update",
    task: id,
    replyTo: null,
    text: `Released task; prior state archived at ${archive}. ${note}`,
  });
  return { archive };
}
