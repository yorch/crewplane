/** Small checks shared by the board commands. */
import { validId, validTaskId } from "../../project.ts";

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export const oneOf = <T extends string>(
  values: readonly T[],
  value: unknown,
): value is T => values.some((known) => known === value);
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** The named fields of a value that may be anything. */
export const fieldsOf = (value: unknown): Record<string, unknown> =>
  isObject(value) ? value : {};
export const errorCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** `missing` names the command and option to give when there is no value. */
export function lane(value: string | undefined, missing: string) {
  ensure(value !== undefined, missing);
  ensure(validId(value), "Agent/owner must be a safe configured identifier");
  return value;
}
export function task(value: unknown, missing = "Task ID is missing") {
  ensure(value !== undefined, missing);
  ensure(validTaskId(value), "Task must be a task-card ID, e.g. P1-01");
  return value;
}
export function uuid(value: string) {
  ensure(/^[a-f0-9-]{36}$/.test(value), "Invalid message ID");
  return value;
}
