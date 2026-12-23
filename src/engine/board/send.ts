/** The send command. */

import { join } from "node:path";
import { coordinatorOf, reviewersOf } from "../../project.ts";
import type { Call, Context } from "./context.ts";
import { git } from "./git.ts";
import {
  assignmentKey,
  kinds,
  requireRecipient,
  type StoredMessage,
  send,
} from "./messages.ts";
import { text } from "./options.ts";
import {
  findAccepted,
  findAssignment,
  findStatus,
  readAssignment,
  readRecord,
  taskEntries,
  withWarnings,
} from "./records.ts";
import { ensure, lane, oneOf, task, uuid } from "./values.ts";

/** Advisory: a review runs only while it names the task's frozen submission. */
async function reviewWarnings(ctx: Context, id: unknown, commit: string) {
  const accepted = await findAccepted(ctx, id);
  const status = await findStatus(ctx, id);
  const submitted = accepted
    ? accepted.sourceCommit
    : status?.state === "ready"
      ? status.commit
      : null;
  if (submitted === commit) return [];
  return [
    submitted
      ? `The reviewer will not start: ${id} was submitted at ${submitted}, not at ${commit}. Send the request again with --commit ${submitted}`
      : `The reviewer will not start yet: ${id} has no submission. This review runs only once ${id} is submitted at ${commit}`,
  ];
}
/** The message `--reply-to` names, once this agent may reply to it this way. */
async function repliedMessage(
  { ctx, o, agent }: Call,
  replyTo: string,
  to: string,
): Promise<StoredMessage> {
  const parent: StoredMessage = await readRecord(
    join(ctx.store, "messages", `${uuid(replyTo)}.json`),
  );
  ensure(
    o.kind === "answer"
      ? !o.task || o.task === parent.task
      : !o.task || !parent.task || o.task === parent.task,
    "Reply task must match the question/request",
  );
  ensure(
    to === parent.from || (to === "all" && parent.to === "all"),
    "Reply to the original sender; broadcast only for an original broadcast",
  );
  const parentAssignment = parent.task
    ? await findAssignment(ctx, parent.task)
    : null;
  const coordinatorTriage =
    agent === coordinatorOf(ctx.policy) &&
    o.kind === "answer" &&
    parent.kind === "question" &&
    parent.task &&
    to === parent.from &&
    parentAssignment?.owner === parent.from &&
    parent.assignmentId === assignmentKey(parentAssignment) &&
    !(await findAccepted(ctx, parent.task));
  ensure(
    parent.to === agent || parent.to === "all" || coordinatorTriage,
    "Message was addressed to another lane",
  );
  if (o.kind === "answer")
    ensure(
      oneOf(["question", "request"], parent.kind),
      "Answers must reference a question/request",
    );
  return parent;
}
/** The commit `--commit` pins, which only a coordinator task request may do. */
function pinnedCommit(ctx: Context, ref: string, allowed: boolean) {
  ensure(allowed, "Only coordinator task requests may pin a commit");
  const commit = git(
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    ctx.root,
  );
  ensure(/^[a-f0-9]{40}$/.test(commit), "Invalid review commit");
  return commit;
}
export async function sendMessage(call: Call) {
  const { ctx, o, agent } = call;
  const byCoordinator = agent === coordinatorOf(ctx.policy);
  const to =
    o.to === "all" ? "all" : lane(o.to, "agents send needs --to RECIPIENT");
  const toReviewer = reviewersOf(ctx.policy).includes(to);
  ensure(oneOf(kinds, o.kind), `Unknown message kind; use ${kinds.join(", ")}`);
  if (o.task) task(o.task);
  if (o.kind === "question" && !o.task)
    ensure(
      !(await taskEntries(ctx)).some(
        (entry) => entry.assignment.owner === agent && !entry.accepted,
      ),
      "Task owners must scope blocking questions with --task",
    );
  if (o.kind === "answer")
    ensure(
      o["reply-to"] || (byCoordinator && o.task),
      "Answers require --reply-to UUID or a coordinator task decision",
    );
  let parent: StoredMessage | undefined;
  if (o["reply-to"]) parent = await repliedMessage(call, o["reply-to"], to);
  else await requireRecipient(ctx, to);
  const messageTask = o.task ?? (parent ? parent.task : null);
  const taskAssignment = messageTask
    ? await findAssignment(ctx, messageTask)
    : null;
  if (o.kind === "answer" && !parent)
    ensure(
      taskAssignment?.owner === to,
      "Coordinator task decisions must address the current owner",
    );
  const boundAssignment =
    parent?.assignmentId ??
    ((taskAssignment?.owner === agent &&
      oneOf(["question", "request"], o.kind)) ||
    (o.kind === "answer" && !parent)
      ? assignmentKey(taskAssignment)
      : undefined);
  const coordinatorRequest = byCoordinator && o.kind === "request";
  const taskRequest = coordinatorRequest && Boolean(messageTask);
  const authorRequest = taskRequest && !toReviewer && to !== "all";
  const targetAssignment = taskRequest
    ? await (authorRequest ? readAssignment : findAssignment)(ctx, messageTask)
    : null;
  const targetStatus = authorRequest
    ? await findStatus(ctx, messageTask)
    : null;
  if (authorRequest)
    ensure(
      targetAssignment?.owner === to,
      "Request must target current assignment owner",
    );
  if (coordinatorRequest && toReviewer)
    ensure(
      o.commit && messageTask,
      "Reviewer requests require --task and exact --commit",
    );
  if (authorRequest && targetStatus?.state === "ready")
    ensure(o.commit, "Author corrections require exact --commit");
  const reviewCommit =
    o.commit === undefined
      ? undefined
      : pinnedCommit(
          ctx,
          o.commit,
          taskRequest && (toReviewer || authorRequest),
        );
  if (authorRequest && o.commit)
    ensure(
      targetStatus?.state === "ready" && reviewCommit === targetStatus.commit,
      "Author correction must pin current frozen submission",
    );
  const warnings =
    reviewCommit && !authorRequest
      ? await reviewWarnings(ctx, messageTask, reviewCommit)
      : [];
  const sent = await send(ctx, {
    ...(targetAssignment || boundAssignment
      ? {
          assignmentId: targetAssignment
            ? assignmentKey(targetAssignment)
            : boundAssignment,
        }
      : {}),
    from: agent,
    to,
    kind: o.kind,
    ...(reviewCommit ? { reviewCommit } : {}),
    task: messageTask,
    replyTo: o["reply-to"] ?? null,
    text: await text(o, ctx.cwd),
  });
  return withWarnings(sent, warnings);
}
