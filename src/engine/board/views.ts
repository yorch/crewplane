/** Read-only commands: board, brief and inbox. */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { validTaskId } from "../../project.ts";
import type { Call, Context } from "./context.ts";
import { messages, unanswered } from "./messages.ts";
import { read, taskPath } from "./records.ts";
import { ensure, fieldsOf, oneOf, task } from "./values.ts";

const briefTextLimit = 1000;
/** A task as the board shows it: every record raw, whatever it holds. */
interface BoardTask {
  task: string;
  assignment: unknown;
  claim: unknown;
  status: unknown;
  accepted: unknown;
  scheduling: unknown;
  scope: unknown;
}
async function boardTasks(ctx: Context) {
  const entries = await readdir(join(ctx.store, "tasks"));
  const tasks: BoardTask[] = [];
  for (const id of entries.filter((id) => validTaskId(id)).sort()) {
    const assignment = await read(taskPath(ctx, id, "assignment.json"), null);
    if (!assignment) continue;
    tasks.push({
      task: id,
      assignment,
      claim: await read(taskPath(ctx, id, "claim.json"), null),
      status: await read(taskPath(ctx, id, "status.json"), null),
      accepted: await read(taskPath(ctx, id, "accepted.json"), null),
      scheduling: await read(taskPath(ctx, id, "metadata.json"), null),
      scope: await read(taskPath(ctx, id, "scope.json"), null),
    });
  }
  return tasks;
}
export async function board(ctx: Context) {
  const tasks = await boardTasks(ctx);
  const all = await messages(ctx);
  return {
    store: ctx.store,
    messages: all,
    tasks,
    unanswered: unanswered(all),
  };
}
export async function brief(ctx: Context) {
  const tasks = await boardTasks(ctx);
  const all = await messages(ctx);
  return {
    store: ctx.store,
    tasks: tasks.map((t) => ({
      task: t.task,
      owner: fieldsOf(t.assignment).owner,
      state: t.accepted
        ? "accepted"
        : (fieldsOf(t.status).state ?? (t.claim ? "claimed" : "assigned")),
      commit: fieldsOf(t.accepted).commit ?? fieldsOf(t.status).commit ?? null,
      scheduling: t.scheduling,
    })),
    unanswered: unanswered(all).map((m) =>
      typeof m.text === "string" && m.text.length > briefTextLimit
        ? { ...m, text: m.text.slice(0, briefTextLimit), truncated: true }
        : m,
    ),
    recent: all.slice(-5).map((m) => ({
      id: m.id,
      from: m.from,
      to: m.to,
      kind: m.kind,
      task: m.task,
      at: m.at,
    })),
  };
}
export async function inbox({ ctx, o, agent }: Call) {
  if (o.task) task(o.task);
  ensure(
    o.unanswered === undefined || oneOf(["true", "false"], o.unanswered),
    "--unanswered must be true or false",
  );
  const limit = o.limit === undefined ? null : Number(o.limit);
  ensure(
    limit === null || (/^\d+$/.test(o.limit ?? "") && limit >= 1),
    "--limit must be a positive integer",
  );
  const since = o.since === undefined ? null : Date.parse(o.since);
  ensure(
    since === null || Number.isFinite(since),
    "--since must be an ISO 8601 time",
  );
  const all = await messages(ctx);
  const found = (o.unanswered === "true" ? unanswered(all) : all).filter(
    (m) =>
      (m.to === agent || m.to === "all") &&
      (!o.task || m.task === o.task) &&
      (since === null || Date.parse(m.at) >= since),
  );
  return limit === null ? found : found.slice(-limit);
}
