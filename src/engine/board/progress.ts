/** A worker's commands: claim, status and checkpoint. */
import { coordinatorOf } from "../../project.ts";
import {
  dependencySatisfied,
  type ScheduleTask,
  validMetadata,
} from "../fair-scheduler.ts";
import type { AssignedCall, Call, Context, TaskCall } from "./context.ts";
import { git, mergeBase } from "./git.ts";
import { claimed, executionGuard } from "./guards.ts";
import {
  assignmentKey,
  type BoardMessage,
  closeRequests,
  messages,
  send,
  taskStates,
  unanswered,
} from "./messages.ts";
import { text } from "./options.ts";
import {
  findAccepted,
  findStatus,
  put,
  read,
  readAssignment,
  type StoredStatus,
  storedCommit,
  taskPath,
  withWarnings,
} from "./records.ts";
import { scopeWarnings } from "./scope.ts";
import { ensure, oneOf } from "./values.ts";

const progressStates: readonly ScheduleTask["state"][] = [
  "assigned",
  "working",
  "blocked",
  "ready",
  "accepted",
];
const textOrNull = (value: unknown) =>
  typeof value === "string" ? value : null;
/** Advisory: the supervisor enforces dependencies, a manual claim only warns. */
async function dependencyWarnings(ctx: Context, id: string) {
  const metadata = await read(taskPath(ctx, id, "metadata.json"), null);
  if (!validMetadata(metadata))
    return ["Scheduling metadata is invalid; dependencies were not checked"];
  const waiting: string[] = [];
  for (const dependency of metadata?.dependsOn ?? []) {
    const status = await findStatus(ctx, dependency.taskId);
    const accepted = await findAccepted(ctx, dependency.taskId);
    if (
      !dependencySatisfied(dependency, {
        state: accepted
          ? "accepted"
          : oneOf(progressStates, status?.state)
            ? status.state
            : "assigned",
        readyCommit: textOrNull(status?.commit),
        acceptedCommit: textOrNull(accepted?.commit),
        acceptedSourceCommit: textOrNull(accepted?.sourceCommit),
      })
    )
      waiting.push(
        `${dependency.taskId} (${dependency.require}${dependency.commit ? ` at ${dependency.commit}` : ""})`,
      );
  }
  return waiting.length
    ? [`Published dependencies are not satisfied: ${waiting.join(", ")}`]
    : [];
}
async function outstandingRevision(ctx: Context, id: string, agent: string) {
  const assignment = await readAssignment(ctx, id);
  const status = await findStatus(ctx, id);
  return unanswered(await messages(ctx)).find(
    (m) =>
      m.from === coordinatorOf(ctx.policy) &&
      m.to === agent &&
      m.task === id &&
      m.kind === "request" &&
      m.assignmentId === assignmentKey(assignment) &&
      m.reviewCommit === status?.commit,
  );
}
export async function claim({ ctx, agent, id, assignment }: AssignedCall) {
  ensure(agent === assignment.owner, "Assigned to another lane");
  ensure(
    agent === coordinatorOf(ctx.policy) || ctx.root !== ctx.primary,
    "Workers must use isolated linked worktrees, not the primary checkout",
  );
  const base = storedCommit(ctx, id, "assignment.json", assignment.baseCommit);
  git(["merge-base", "--is-ancestor", base, "HEAD"], ctx.root);
  await executionGuard(ctx, id, agent);
  const branch = git(["branch", "--show-current"], ctx.root);
  ensure(branch, "Claim requires a named branch");
  const claim = {
    agent,
    task: id,
    worktree: ctx.root,
    branch,
    at: new Date().toISOString(),
  };
  const warnings = await dependencyWarnings(ctx, id);
  await put(ctx, taskPath(ctx, id, "claim.json"), claim, true);
  return withWarnings(claim, warnings);
}
/** Refuses `working` unless the lane is free; returns the revision it starts. */
async function startWork(
  { ctx, agent, id }: TaskCall,
  previous: StoredStatus | null,
) {
  const revising = previous?.state === "ready";
  await executionGuard(
    ctx,
    id,
    agent,
    revising || previous?.state === "blocked" || !!previous?.revisionRequestId,
  );
  if (!revising) return undefined;
  const revision = await outstandingRevision(ctx, id, agent);
  ensure(
    revision,
    "Frozen submission requires an outstanding coordinator revision request",
  );
  return revision;
}
/** The commit `ready` submits: the clean HEAD of the claimed worktree. */
function submittedCommit({ ctx, o }: Call) {
  ensure(o.commit, "Ready requires --commit HEAD (or exact SHA)");
  const commit = git(
    ["rev-parse", "--verify", `${o.commit}^{commit}`],
    ctx.root,
  );
  ensure(
    commit === git(["rev-parse", "HEAD"], ctx.root),
    "Ready commit must be current worktree HEAD",
  );
  ensure(
    git(["status", "--porcelain"], ctx.root) === "",
    "Commit or remove task-local changes before ready",
  );
  return commit;
}
/** The correction a status serves: a new one, or the one already under way. */
function revisionFields(
  revision: BoardMessage | undefined,
  previous: StoredStatus | null,
) {
  if (revision)
    return {
      revisionRequestId: revision.id,
      revisionCommit: revision.reviewCommit,
    };
  if (previous?.revisionRequestId)
    return {
      revisionRequestId: previous.revisionRequestId,
      revisionCommit: previous.revisionCommit,
    };
  return {};
}
/**
 * A new submission serves the author's corrections and leaves reviews of
 * any other commit without a subject. Repeating the same submission closes
 * only the correction it served.
 */
const closeServed = (
  { ctx, agent, id, assignment }: AssignedCall,
  all: BoardMessage[],
  previous: StoredStatus | null,
  commit: string,
) =>
  closeRequests(
    ctx,
    all,
    id,
    assignment,
    (request) =>
      request.to === agent
        ? previous?.state !== "ready" ||
          request.id === previous.revisionRequestId
        : previous?.state !== "ready" && request.reviewCommit !== commit,
    (request) =>
      request.to === agent
        ? `Superseded by frozen submission ${commit}`
        : `Closed: the author submitted ${commit}, which replaces ${request.reviewCommit}. No review is inferred.`,
  );
async function recordProgress(
  call: AssignedCall,
  state: string | undefined,
  checkpointing: boolean,
) {
  const { ctx, o, agent, id, assignment } = call;
  await claimed(ctx, id, agent);
  ensure(oneOf(taskStates, state), "State must be working, blocked or ready");
  const previous = await findStatus(ctx, id);
  const revision =
    state === "working" ? await startWork(call, previous) : undefined;
  if (checkpointing) {
    ensure(
      previous?.state !== "ready",
      "Frozen submission requires an explicit working revision transition through its original claim",
    );
    await executionGuard(ctx, id, agent, false, true);
  }
  const commit = state === "ready" ? submittedCommit(call) : null;
  if (
    previous?.state === "ready" &&
    (state !== "ready" || commit !== previous.commit)
  ) {
    if (state !== "working") await executionGuard(ctx, id, agent);
    ensure(
      state === "working",
      "Frozen submission requires an explicit working revision transition through its original claim",
    );
  }
  const status = {
    agent,
    task: id,
    state,
    ...revisionFields(revision, previous),
    ...(checkpointing ? { checkpointed: true } : {}),
    commit,
    at: new Date().toISOString(),
    text: await text(o, ctx.cwd),
  };
  // Read everything that can fail before the first write.
  let warnings: string[] = [];
  let all: BoardMessage[] = [];
  if (commit) {
    const fork = mergeBase(
      commit,
      git(["rev-parse", "HEAD"], ctx.primary),
      ctx.root,
    );
    warnings = await scopeWarnings(
      ctx,
      id,
      fork && fork !== commit
        ? fork
        : storedCommit(ctx, id, "assignment.json", assignment.baseCommit),
      commit,
    );
    all = await messages(ctx);
  }
  const event = await send(ctx, {
    from: agent,
    to: coordinatorOf(ctx.policy),
    kind: state === "ready" ? "handoff" : "update",
    task: id,
    replyTo: null,
    text: status.text,
    state: status.state,
    ...(checkpointing ? { checkpointed: true } : {}),
    commit,
  });
  await put(ctx, taskPath(ctx, id, "status.json"), {
    ...status,
    messageId: event.id,
  });
  if (commit) await closeServed(call, all, previous, commit);
  return withWarnings(status, warnings);
}
export const status = (call: AssignedCall) =>
  recordProgress(call, call.o.state, false);
export async function checkpoint(call: AssignedCall) {
  ensure(
    !call.o.state && !call.o.commit,
    "Checkpoint records blocked state without a new submission SHA",
  );
  return recordProgress(call, "blocked", true);
}
