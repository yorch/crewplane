/** Published path scopes and their overlaps. */

import { isAbsolute } from "node:path";
import { coordinatorOf } from "../../project.ts";
import type { Context } from "./context.ts";
import { git } from "./git.ts";
import { read, taskPath } from "./records.ts";
import { ensure, fieldsOf } from "./values.ts";

const insideScope = (path: string, scope: string[]) =>
  scope.some((allowed) => path === allowed || path.startsWith(`${allowed}/`));
export function scopePaths(value: unknown) {
  ensure(
    Array.isArray(value) && value.length > 0 && value.length <= 64,
    "Scope requires 1–64 paths",
  );
  return [
    ...new Set(
      value.map((path: unknown) => {
        ensure(
          typeof path === "string" &&
            path.length > 0 &&
            path.length <= 256 &&
            // Names match literally, so brackets, braces and inner spaces are
            // safe; * and ? are refused because they are never meant so.
            !/[\\:*?]|[^\S ]/.test(path) &&
            [...path].every(
              (character) =>
                character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
            ) &&
            !isAbsolute(path),
          "Scope paths must be relative paths without backslashes, colons, the wildcards * and ?, or tabs and line breaks",
        );
        const normalized = path.replace(/\/$/, "");
        ensure(
          normalized
            .split("/")
            .every((part) => part && part !== "." && part !== ".."),
          "Scope paths must not contain traversal or empty segments",
        );
        ensure(
          normalized.split("/").every((part) => part === part.trim()),
          "Scope paths must not have a space at the start or end of a name",
        );
        return normalized;
      }),
    ),
  ];
}
export async function optionalScope(ctx: Context, id: string) {
  const value = await read(taskPath(ctx, id, "scope.json"), null);
  if (value === null) return null;
  const scope = fieldsOf(value);
  ensure(
    scope.version === 1 &&
      scope.task === id &&
      scope.by === coordinatorOf(ctx.policy),
    `Invalid coordinator scope for ${id}`,
  );
  return scopePaths(scope.paths);
}
export async function knownScope(ctx: Context, id: string) {
  const paths = await optionalScope(ctx, id);
  ensure(
    paths !== null,
    `Unknown coordinator scope for ${id}; publish scope before pipelining`,
  );
  return paths;
}
export function overlaps(left: string[], right: string[]) {
  return left.some((a) =>
    right.some(
      (b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`),
    ),
  );
}
/** Advisory: paths a submission changes outside the coordinator's published scope. */
export async function scopeWarnings(
  ctx: Context,
  id: string,
  base: string,
  tip: string,
) {
  let scope: string[] | null;
  try {
    scope = await optionalScope(ctx, id);
  } catch {
    return ["Published scope is invalid; changed paths were not checked"];
  }
  if (!scope) return [];
  const outside = git(
    ["diff-tree", "-r", "-z", "--name-only", "--no-renames", base, tip, "--"],
    ctx.root,
  )
    .split("\0")
    .filter((path) => path && !insideScope(path, scope));
  if (!outside.length) return [];
  const more = outside.length - 20;
  return [
    `Changed paths outside the published scope: ${outside.slice(0, 20).join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
  ];
}
