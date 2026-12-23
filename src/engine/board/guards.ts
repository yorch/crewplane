/** Who may work on a task, and from which worktree. */
import { type Context, controlState, runRecords } from "./context.ts";
import {
  findAccepted,
  findClaim,
  readAssignment,
  taskEntries,
} from "./records.ts";
import { knownScope, overlaps } from "./scope.ts";
import { ensure } from "./values.ts";

export async function claimed(ctx: Context, id: string, agent: string) {
  const assignment = await readAssignment(ctx, id);
  const claim = await findClaim(ctx, id);
  ensure(claim, `Task ${id} is not claimed; claim it from its worktree first`);
  ensure(
    assignment.owner === agent && claim.agent === agent,
    "Task belongs to another lane",
  );
  ensure(
    claim.worktree === ctx.root,
    "Run task status commands from its claimed worktree",
  );
  ensure(!(await findAccepted(ctx, id)), "Task is already accepted");
  return { assignment, claim };
}
export async function executionGuard(
  ctx: Context,
  id: string,
  agent: string,
  revision = false,
  checkpoint = false,
) {
  const state = await controlState(ctx);
  for (const record of runRecords(state)) {
    ensure(
      record.lane !== agent ||
        record.status !== "running" ||
        (record.task === id && record.cwd === ctx.root),
      `Lane ${agent} has another running native record; wait for its checkpoint`,
    );
  }
  for (const entry of await taskEntries(ctx)) {
    if (entry.id === id) continue;
    // A worker's checkout stays with its accepted task. The primary is where the
    // coordinator works by design, so accepted work there frees it again.
    ensure(
      entry.claim?.worktree !== ctx.root ||
        (entry.accepted && ctx.root === ctx.primary),
      `Worktree already claimed by ${entry.id}; preserve frozen resources`,
    );
    if (checkpoint || entry.accepted || entry.assignment.owner !== agent)
      continue;
    ensure(
      entry.status?.state === "ready" ||
        (revision &&
          ((!entry.claim && !entry.status) ||
            (entry.status?.state === "blocked" &&
              entry.status.checkpointed === true))),
      `Lane ${agent} already has active task ${entry.id}`,
    );
    ensure(
      !overlaps(await knownScope(ctx, id), await knownScope(ctx, entry.id)),
      `Coordinator scopes overlap with ${entry.id}`,
    );
  }
}
