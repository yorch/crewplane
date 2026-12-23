/** What only the coordinator publishes: schedule, scope and assignment. */

import { randomUUID } from "node:crypto";
import { coordinatorOf, reviewersOf } from "../../project.ts";
import { cardOwner } from "../../task-card.ts";
import type { Metadata, Priority } from "../fair-scheduler.ts";
import type { TaskCall } from "./context.ts";
import { commitOf, committedCard, git } from "./git.ts";
import { jsonOption, text } from "./options.ts";
import { findAssignment, put, read, taskEntries, taskPath } from "./records.ts";
import { knownScope, optionalScope, overlaps, scopePaths } from "./scope.ts";
import { ensure, fieldsOf, isObject, lane, oneOf, task } from "./values.ts";

const priorities: readonly Priority[] = [
  "urgent-operational",
  "gate-critical",
  "normal",
  "low",
];
function schedulingDependencies(
  value: unknown,
  ownTask: string,
): Metadata["dependsOn"] {
  ensure(
    Array.isArray(value) && value.length <= 64,
    "Dependencies require an array of at most 64 entries",
  );
  const seen = new Set<string>();
  return value.map((dependency: unknown) => {
    ensure(
      isObject(dependency) &&
        Object.keys(dependency).every((key) =>
          ["taskId", "require", "commit"].includes(key),
        ),
      "Invalid scheduling dependency fields",
    );
    const dependencyTask = task(dependency.taskId);
    ensure(
      dependencyTask !== ownTask && !seen.has(dependencyTask),
      "Dependencies must be distinct other tasks",
    );
    seen.add(dependencyTask);
    ensure(
      oneOf(["accepted", "ready"], dependency.require),
      "Dependency require must be accepted or ready",
    );
    const commit = dependency.commit ?? null;
    ensure(
      commit === null ||
        (typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit)),
      "Dependency commit must be a full lowercase SHA or null",
    );
    ensure(
      dependency.require !== "ready" || commit !== null,
      "Ready dependency requires an exact commit",
    );
    return { taskId: dependencyTask, require: dependency.require, commit };
  });
}
export async function schedule({ ctx, o, agent, id }: TaskCall) {
  ensure(
    agent === coordinatorOf(ctx.policy),
    "Only the coordinator publishes scheduling metadata",
  );
  // Require an actual committed task card; a priority entry does not authorize implementation.
  committedCard(ctx, "HEAD", id, "HEAD");
  ensure(oneOf(priorities, o.priority), "Unknown scheduling priority");
  const stored = await read(taskPath(ctx, id, "metadata.json"), null);
  const prior = fieldsOf(stored);
  const assignment = await findAssignment(ctx, id);
  const enqueuedAt =
    prior.enqueuedAt ??
    (o["enqueued-at"] === undefined
      ? assignment
        ? Date.parse(String(assignment.at))
        : Date.now()
      : Number(o["enqueued-at"]));
  ensure(
    typeof enqueuedAt === "number" &&
      Number.isSafeInteger(enqueuedAt) &&
      enqueuedAt >= 0 &&
      enqueuedAt <= Date.now(),
    "Enqueue time must be a nonfuture epoch millisecond integer",
  );
  ensure(
    !stored ||
      o["enqueued-at"] === undefined ||
      Number(o["enqueued-at"]) === prior.enqueuedAt,
    "Existing enqueue time is immutable",
  );
  const dependsOn = schedulingDependencies(
    o["dependencies-json"] === undefined
      ? (prior.dependsOn ?? [])
      : jsonOption(o, "dependencies-json", "[]"),
    id,
  );
  const metadata: Metadata = {
    version: 1,
    priority: o.priority,
    dependsOn,
    reviewOf: null,
    enqueuedAt,
    updatedBy: coordinatorOf(ctx.policy),
  };
  await put(ctx, taskPath(ctx, id, "metadata.json"), metadata);
  return metadata;
}
export async function publishScope({ ctx, o, agent, id }: TaskCall) {
  ensure(
    agent === coordinatorOf(ctx.policy),
    "Only the coordinator publishes scope",
  );
  const paths = scopePaths(jsonOption(o, "paths-json", '["src/example"]'));
  // Known scopes are exclusive across lanes as well as pipelined submissions.
  // Unknown legacy cross-lane scopes remain governed by the engineering protocol.
  const entries = await taskEntries(ctx);
  const own = entries.find((entry) => entry.id === id);
  for (const entry of entries) {
    if (entry.id === id || entry.accepted) continue;
    const otherPaths =
      own && !own.accepted && entry.assignment.owner === own.assignment.owner
        ? await knownScope(ctx, entry.id)
        : await optionalScope(ctx, entry.id);
    if (otherPaths)
      ensure(
        !overlaps(paths, otherPaths),
        `Coordinator scopes overlap with ${entry.id}`,
      );
  }
  const scope = {
    version: 1,
    task: id,
    paths,
    at: new Date().toISOString(),
    by: coordinatorOf(ctx.policy),
  };
  await put(ctx, taskPath(ctx, id, "scope.json"), scope);
  return scope;
}
export async function assign({ ctx, o, agent, id }: TaskCall) {
  ensure(
    agent === coordinatorOf(ctx.policy),
    "Only the coordinator assigns tasks",
  );
  const owner = lane(o.owner, "agents assign needs --owner ID");
  ensure(
    !reviewersOf(ctx.policy).includes(owner),
    "Send reviewers a pinned verification request; do not assign implementation ownership",
  );
  ensure(o.ref, "Assignment requires an approved --ref commit");
  const baseCommit = commitOf(o.ref, ctx.root);
  const primaryHead = git(["rev-parse", "HEAD"], ctx.primary);
  try {
    git(["merge-base", "--is-ancestor", baseCommit, primaryHead], ctx.root);
  } catch {
    throw new Error("Assignment base must be primary HEAD or its ancestor");
  }
  const card = committedCard(
    ctx,
    baseCommit,
    id,
    `--ref ${baseCommit.slice(0, 12)}`,
  );
  const named = cardOwner(card);
  ensure(
    named === owner,
    named
      ? `Owner does not match the committed task card, which names ${named}`
      : `The committed task card has no owner field; start a line with "Owner: ${owner}" and commit it`,
  );
  for (const entry of await taskEntries(ctx)) {
    if (entry.id === id || entry.accepted) continue;
    if (entry.assignment.owner === owner) {
      ensure(
        entry.status?.state === "ready",
        `Lane ${owner} already has active task ${entry.id}`,
      );
      ensure(
        !overlaps(await knownScope(ctx, id), await knownScope(ctx, entry.id)),
        `Coordinator scopes overlap with ${entry.id}`,
      );
    } else {
      const mine = await optionalScope(ctx, id),
        other = await optionalScope(ctx, entry.id);
      if (mine && other)
        ensure(
          !overlaps(mine, other),
          `Coordinator scopes overlap with ${entry.id}`,
        );
    }
  }
  const assignment = {
    id: randomUUID(),
    task: id,
    owner,
    baseCommit,
    at: new Date().toISOString(),
    text: await text(o, ctx.cwd),
  };
  await put(ctx, taskPath(ctx, id, "assignment.json"), assignment, true);
  return assignment;
}
