/** The records of the coordination store, as stored and as read. */

import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { publishJson } from "../../io.ts";
import { validTaskId } from "../../project.ts";
import type { Context } from "./context.ts";
import { ensure, errorCode, errorMessage, isObject, task } from "./values.ts";

/** Far above any record the CLI writes (text is at most 32768 characters) and
 * above the 1 MiB from which the dashboard only counts a message. */
export const maxRecordBytes = 16 * 1024 * 1024;
export const maxControlBytes = 64 * 1024 * 1024;
/*
 * Records as stored. Agents can write the board, so a field is unknown until
 * the code that uses it as more than an operand of a comparison has checked it.
 */
export interface StoredAssignment {
  id?: unknown;
  owner?: unknown;
  baseCommit?: unknown;
  at?: unknown;
}
interface StoredClaim {
  agent?: unknown;
  worktree?: unknown;
}
export interface StoredStatus {
  state?: unknown;
  commit?: unknown;
  checkpointed?: unknown;
  revisionRequestId?: unknown;
  revisionCommit?: unknown;
}
interface StoredAcceptance {
  commit?: unknown;
  sourceCommit?: unknown;
}
interface TaskEntry {
  id: string;
  assignment: StoredAssignment;
  claim: StoredClaim | null;
  status: StoredStatus | null;
  accepted: StoredAcceptance | null;
}
/**
 * Agents can write the board, so a record may be anything: never block on a
 * FIFO and never read without a bound. Symlinks are followed.
 */
export async function readBounded(path: string, maxBytes: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    ensure(stat.isFile(), "not a regular file");
    ensure(stat.size <= maxBytes, `larger than ${maxBytes} bytes`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
/** Name the record store-relative; never echo its content or an absolute path. */
export function recordError(path: string, error: unknown) {
  const board = path.match(/\/((?:tasks\/[^/]+|messages)\/[^/]+)$/)?.[1];
  const name = board ? `board record ${board}` : `record ${basename(path)}`;
  if (errorCode(error) === "ENOENT")
    return Object.assign(new Error(`Missing ${name}`), { code: "ENOENT" });
  const reason =
    error instanceof SyntaxError
      ? "invalid JSON"
      : (errorCode(error) ?? errorMessage(error));
  return Object.assign(
    new Error(`Unreadable ${name} (${reason}); inspect it`),
    { code: "RECORD_UNREADABLE" },
  );
}
/** The JSON of a record, or `fallback` when there is no file. */
export async function read(
  path: string,
  fallback?: null,
  maxBytes = maxRecordBytes,
): Promise<unknown> {
  try {
    return JSON.parse(await readBounded(path, maxBytes));
  } catch (error) {
    if (errorCode(error) === "ENOENT" && fallback !== undefined)
      return fallback;
    throw recordError(path, error);
  }
}
/** A record whose fields a command relies on; other content is never half-used. */
function objectRecord(path: string, value: unknown) {
  if (!isObject(value)) throw recordError(path, new Error("not a JSON object"));
  return value;
}
export const readRecord = async (path: string) =>
  objectRecord(path, await read(path));
/** Null when there is no such record. */
export async function findRecord(path: string, maxBytes?: number) {
  const value = await read(path, null, maxBytes);
  return value === null ? null : objectRecord(path, value);
}
export const put = (
  ctx: Context,
  path: string,
  value: object,
  exclusive = false,
) =>
  publishJson(path, value, {
    exclusive,
    directoryRoot: path.startsWith(`${ctx.store}/`) ? ctx.store : ctx.common,
  });
export function taskPath(
  ctx: Context,
  id: unknown,
  file: `${"assignment" | "claim" | "status" | "accepted" | "metadata" | "scope"}.json`,
) {
  return join(ctx.store, "tasks", task(id), file);
}
export const readAssignment = (
  ctx: Context,
  id: unknown,
): Promise<StoredAssignment> =>
  readRecord(taskPath(ctx, id, "assignment.json"));
export const findAssignment = (
  ctx: Context,
  id: unknown,
): Promise<StoredAssignment | null> =>
  findRecord(taskPath(ctx, id, "assignment.json"));
export const findClaim = (
  ctx: Context,
  id: unknown,
): Promise<StoredClaim | null> => findRecord(taskPath(ctx, id, "claim.json"));
export const findStatus = (
  ctx: Context,
  id: unknown,
): Promise<StoredStatus | null> => findRecord(taskPath(ctx, id, "status.json"));
export const findAccepted = (
  ctx: Context,
  id: unknown,
): Promise<StoredAcceptance | null> =>
  findRecord(taskPath(ctx, id, "accepted.json"));
/** A stored commit as git needs it: text. */
export function storedCommit(
  ctx: Context,
  id: string,
  file: "assignment.json" | "status.json",
  value: unknown,
) {
  if (typeof value !== "string")
    throw recordError(
      taskPath(ctx, id, file),
      new Error("its commit is not text"),
    );
  return value;
}
export async function taskEntries(ctx: Context) {
  const result: TaskEntry[] = [];
  for (const id of await readdir(join(ctx.store, "tasks"))) {
    if (!validTaskId(id)) continue;
    const assignment = await findAssignment(ctx, id);
    if (!assignment) continue;
    result.push({
      id,
      assignment,
      claim: await findClaim(ctx, id),
      status: await findStatus(ctx, id),
      accepted: await findAccepted(ctx, id),
    });
  }
  return result;
}
/** Warnings belong to the command's result only, never to the stored record. */
export const withWarnings = (record: object, warnings: string[]) =>
  warnings.length ? { ...record, warnings } : record;
