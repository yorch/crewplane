/** Messages: reading, writing, closing requests and who can be addressed. */

import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { checkControlDirectory, controlDirectory } from "../../control.ts";
import {
  coordinatorOf,
  reviewersOf,
  validId,
  validTaskId,
} from "../../project.ts";
import { cardOwner } from "../../task-card.ts";
import type { Context } from "./context.ts";
import {
  maxControlBytes,
  maxRecordBytes,
  put,
  read,
  readBounded,
  recordError,
  type StoredAssignment,
  taskEntries,
} from "./records.ts";
import { ensure, fieldsOf, isObject, oneOf } from "./values.ts";

export const kinds = [
  "question",
  "answer",
  "update",
  "handoff",
  "request",
] as const;
export const taskStates = ["working", "blocked", "ready"] as const;
type TaskState = (typeof taskStates)[number];
export interface StoredMessage {
  id?: unknown;
  at?: unknown;
  from?: unknown;
  to?: unknown;
  kind?: unknown;
  task?: unknown;
  assignmentId?: unknown;
  reviewCommit?: unknown;
  replyTo?: unknown;
  text?: unknown;
}
/** What every message on the board is checked for. */
export type BoardMessage = StoredMessage & { id: string; at: string };
/** A message to write; `send` adds the version, id and time. */
interface MessageDraft {
  /** Not only text: an answer that closes a request copies the request's own. */
  from: unknown;
  to: string;
  kind: (typeof kinds)[number];
  task: unknown;
  replyTo: string | null;
  text: string;
  assignmentId?: unknown;
  reviewCommit?: string;
  state?: TaskState;
  checkpointed?: true;
  commit?: string | null;
}
const isBoardMessage = (value: unknown): value is BoardMessage =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.at === "string";
async function readMessage(path: string) {
  const message = await read(path);
  if (!isBoardMessage(message))
    throw recordError(path, new Error("not a message"));
  return message;
}
export async function messages(ctx: Context) {
  const files = (await readdir(join(ctx.store, "messages"))).filter((f) =>
    /^[a-f0-9-]{36}\.json$/.test(f),
  );
  // Bounded concurrency: tens of thousands of messages must not exhaust
  // file descriptors under Node (the executable's runtime does not).
  const found: BoardMessage[] = [];
  for (let i = 0; i < files.length; i += 256)
    found.push(
      ...(await Promise.all(
        files
          .slice(i, i + 256)
          .map((f) => readMessage(join(ctx.store, "messages", f))),
      )),
    );
  return found.sort(
    (a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id),
  );
}
/** Questions and requests nobody has answered yet, oldest first. */
export function unanswered(all: BoardMessage[]) {
  const answered = new Set(
    all.filter((m) => m.kind === "answer").map((m) => m.replyTo),
  );
  return all.filter(
    (m) => oneOf(["question", "request"], m.kind) && !answered.has(m.id),
  );
}
export async function send(ctx: Context, value: MessageDraft) {
  const message = {
    schemaVersion: 1,
    id: randomUUID(),
    at: new Date().toISOString(),
    ...value,
  };
  await put(
    ctx,
    join(ctx.store, "messages", `${message.id}.json`),
    message,
    true,
  );
  return message;
}
/** Close coordinator requests of one assignment that can no longer be served. */
export async function closeRequests(
  ctx: Context,
  all: BoardMessage[],
  id: string,
  assignment: StoredAssignment,
  moot: (request: BoardMessage) => boolean,
  reason: (request: BoardMessage) => string,
) {
  for (const request of unanswered(all)) {
    if (
      request.from === coordinatorOf(ctx.policy) &&
      request.kind === "request" &&
      request.task === id &&
      request.assignmentId === assignmentKey(assignment) &&
      (request.to === assignment.owner ||
        oneOf(reviewersOf(ctx.policy), request.to)) &&
      moot(request)
    )
      await send(ctx, {
        from: request.to,
        to: request.from,
        kind: "answer",
        task: id,
        assignmentId: request.assignmentId,
        replyTo: request.id,
        text: reason(request),
      });
  }
}
/**
 * Agents a message can reach: policy roles, configured lanes, owners named by
 * assignments or task cards, and anyone who already wrote to the board.
 */
async function knownRecipients(ctx: Context) {
  const known = new Set<unknown>([
    coordinatorOf(ctx.policy),
    ...reviewersOf(ctx.policy),
    ...Object.keys(ctx.policy.promptFiles ?? {}),
  ]);
  try {
    const control = controlDirectory(ctx.primary);
    if (checkControlDirectory(control)) {
      const config = await read(
        join(control, "config.json"),
        null,
        maxControlBytes,
      );
      for (const id of Object.keys(fieldsOf(fieldsOf(config).lanes)))
        known.add(id);
    }
  } catch {
    // An unusable control directory names no lanes; the board still does.
  }
  for (const entry of await taskEntries(ctx)) known.add(entry.assignment.owner);
  const cards = join(ctx.primary, ctx.policy.tasksPath);
  for (const name of await readdir(cards).catch(() => [])) {
    if (!name.endsWith(".md") || !validTaskId(name.slice(0, -3))) continue;
    const card = await readBounded(join(cards, name), maxRecordBytes).catch(
      () => "",
    );
    const owner = cardOwner(card);
    if (owner) known.add(owner);
  }
  for (const message of await messages(ctx)) known.add(message.from);
  return [...known].filter(validId).sort();
}
export async function requireRecipient(ctx: Context, to: string) {
  if (
    to === "all" ||
    to === coordinatorOf(ctx.policy) ||
    reviewersOf(ctx.policy).includes(to)
  )
    return;
  const known = await knownRecipients(ctx);
  ensure(
    known.includes(to),
    `Unknown recipient ${to}; use all or one of: ${known.join(", ")}`,
  );
}
/** What binds a message to one assignment; early assignments have no id. */
export const assignmentKey = (assignment: StoredAssignment | null) =>
  assignment?.id ?? assignment?.at;
