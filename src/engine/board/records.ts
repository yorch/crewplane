/** The records of the coordination store, as stored and as read. */

import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { publishJson } from "../../io.ts";
import { printablePath, validTaskId } from "../../project.ts";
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
const setAside = "rename it by adding .unreadable to its name";
const hold = "`crewplane pause --all true`";
const release = "then `crewplane resume --all true`";
/**
 * What an operator can safely do about each damaged record. A task without one
 * of its records means something else to the scheduler (without `accepted.json`
 * it is unfinished work), so agents are held until the record is written again.
 */
const repairs: Record<string, (task: string) => string> = {
  "assignment.json": (task) =>
    `Otherwise hold the agents (${hold}), ${setAside}, assign ${task} again to the same owner with \`crewplane agents assign\`, ${release}. An owner that has another active task has to finish that first. Open requests about ${task} have to be sent again`,
  "claim.json": (task) =>
    `Otherwise hold the agents (${hold}), wait until no agent runs on ${task}, ${setAside} and have the owner claim ${task} again from the same worktree (\`crewplane agents claim\`), ${release}. An owner that has another active task has to finish that first`,
  "status.json": (task) =>
    `Otherwise hold the agents (${hold}), wait until no agent runs on ${task}, ${setAside} and have the owner report ${task} again from its worktree (\`crewplane agents status\`), ${release}. The last report is also in the messages`,
  "accepted.json": (task) =>
    `Do not just remove it: ${task} would count as unfinished and an agent could start it again. Without a backup, hold the agents (${hold}), ${setAside}, have the coordinator accept ${task} again (\`crewplane agents accept\` with the same --strategy and --integration-base), ${release}. Only the current commit can be accepted: if a rebase or squash of ${task} was followed by other commits, check out the commit that brought it in first (\`git switch --detach SHA\` in the primary checkout), accept it, then switch back`,
  "metadata.json": (task) =>
    `Otherwise hold the agents (${hold}), because ${task} would no longer wait for its dependencies, ${setAside}, publish its priority and dependencies again (\`crewplane agents schedule\`), ${release}`,
  "scope.json": (task) =>
    `Otherwise hold the agents (${hold}), because nothing would keep other tasks off its paths, ${setAside}, publish the scope of ${task} again (\`crewplane agents scope\`), ${release}`,
};
/** The way on for a record whose content is damaged, or "" when it has none. */
function repair(path: string): string {
  // The steps are the operator's; a supervised agent only reports the problem.
  if (process.env.CREWPLANE_HEADLESS_LANE) return "";
  const intact = "Restore it from a backup if you have one.";
  const [, id = "", file = ""] = /\/tasks\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
  if (Object.hasOwn(repairs, file)) return `${intact} ${repairs[file]?.(id)}`;
  if (/\/messages\/[^/]+$/.test(path))
    return `${intact} Otherwise ${setAside}: only this message is lost. A question or request in it has to be sent again, and a question it answered is open again`;
  if (/\/(repository|crewplane-project)\.json$/.test(path))
    return `${intact} Otherwise make sure that it belongs to this project and ${setAside}: the next command in the primary checkout writes it again`;
  return "";
}
/**
 * Name the record, where it is and the safe step; never echo its content. A
 * control file is only named: agents read this too and are not told its path.
 */
export function recordError(path: string, error: unknown) {
  const board = path.match(/\/((?:tasks\/[^/]+|messages)\/[^/]+)$/)?.[1];
  const name = board ? `board record ${board}` : `record ${basename(path)}`;
  if (errorCode(error) === "ENOENT")
    return Object.assign(new Error(`Missing ${name}`), { code: "ENOENT" });
  const reason =
    error instanceof SyntaxError
      ? "invalid JSON"
      : (errorCode(error) ?? errorMessage(error));
  // An error code means that the file could not be opened, not that it is bad.
  const step = repair(path);
  const way = step
    ? `: ${printablePath(path)}. ${errorCode(error) ? "Restore access to it; do not remove it" : step}`
    : "";
  return Object.assign(
    new Error(`Unreadable ${name} (${reason}); inspect it${way}`),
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
