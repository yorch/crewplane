/** The project a command runs in, its store and the supervisor state beside it. */

import { join } from "node:path";
import { checkControlDirectory, controlDirectory } from "../../control.ts";
import { durableMkdir } from "../../io.ts";
import {
  discoverProject,
  type ProjectPolicy,
  projectPolicy,
} from "../../project.ts";
import type { Options } from "./options.ts";
import {
  findRecord,
  maxControlBytes,
  put,
  read,
  readRecord,
  type StoredAssignment,
} from "./records.ts";
import { ensure, errorCode, isObject } from "./values.ts";

export type Context = ReturnType<typeof discoverProject> & {
  cwd: string;
  policy: ProjectPolicy;
};
export async function context(cwd: string): Promise<Context> {
  const identity = discoverProject(cwd);
  return { ...identity, cwd, policy: projectPolicy(identity.primary) };
}
export async function prepare(ctx: Context) {
  await durableMkdir(ctx.store);
  await durableMkdir(join(ctx.store, "messages"), { root: ctx.store });
  await durableMkdir(join(ctx.store, "tasks"), { root: ctx.store });
  const path = join(ctx.store, "repository.json");
  try {
    await put(
      ctx,
      path,
      { application: "crewplane", schemaVersion: 1, gitCommonDir: ctx.common },
      true,
    );
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  const meta = await readRecord(path);
  ensure(
    meta.application === "crewplane" &&
      meta.schemaVersion === 1 &&
      meta.gitCommonDir === ctx.common,
    "Store belongs to a different Git repository or protocol version",
  );
  if (ctx.root === ctx.primary) {
    const bindingPath = join(ctx.common, "crewplane-project.json");
    const binding = await read(bindingPath, null);
    if (!binding) {
      try {
        await put(
          ctx,
          bindingPath,
          { version: 1, root: ctx.primary, common: ctx.common },
          true,
        );
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    }
    const current = await readRecord(bindingPath);
    ensure(
      current.version === 1 &&
        current.root === ctx.primary &&
        current.common === ctx.common,
      "Primary project binding requires explicit inspection",
    );
  }
}
/**
 * Supervisor run state, for READING only. Under a supervised child
 * (CREWPLANE_HEADLESS_LANE) a missing control directory or state file REFUSES
 * the guard, since a child with a changed HOME or state base would otherwise
 * bypass it; outside a child, absence means no supervisor has run. Either way
 * this is an advisory guard: without an OS sandbox a same-user agent can still
 * edit the board directly.
 */
export async function controlState(ctx: Context) {
  const control = controlDirectory(ctx.primary);
  const supervised = Boolean(process.env.CREWPLANE_HEADLESS_LANE);
  if (!checkControlDirectory(control)) {
    ensure(!supervised, "Supervisor control state is unavailable; refusing");
    return null;
  }
  const state = await findRecord(join(control, "state.json"), maxControlBytes);
  ensure(
    !supervised || state !== null,
    "Supervisor control state is unavailable; refusing",
  );
  return state;
}
/** The supervisor's agent records; one it could not have written refuses the guard. */
export function runRecords(state: { records?: unknown } | null) {
  const records = state?.records ?? {};
  const invalid =
    "Supervisor control state holds an invalid run record; run crewplane doctor";
  ensure(isObject(records), invalid);
  const found = Object.values(records);
  ensure(found.every(isObject), invalid);
  return found;
}
/** What a handler works with: the project, the options and who acts. */
export interface Call {
  ctx: Context;
  o: Options;
  agent: string;
}
export interface TaskCall extends Call {
  id: string;
}
export interface AssignedCall extends TaskCall {
  assignment: StoredAssignment;
}
export const storeInfo = (ctx: Context) => ({
  store: ctx.store,
  gitCommonDir: ctx.common,
  projectRoot: ctx.primary,
  schemaVersion: 1,
});
