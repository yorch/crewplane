import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import {
  checkControlDirectory,
  controlDirectory,
  legacySupervisorDirectory,
} from "../control.ts";
import { standaloneBinary } from "../environment.ts";
import { isProcessAlive } from "../liveness.ts";
import { isLive, supervisorLiveness } from "../migrate.ts";
import {
  discoverProject,
  type ProjectVersionError,
  printablePath,
  writeProjectPin,
} from "../project.ts";
import { compareVersions, dispatchTarget, releasesRoot } from "../update.ts";
import { type Invocation, optional, options, output } from "./shared.ts";

/** The retained-release directory, or why it cannot be determined. */
const safeRoot = () => {
  try {
    return printablePath(releasesRoot());
  } catch (error) {
    return `(unavailable: ${error instanceof Error ? error.message : "invalid environment"})`;
  }
};
/**
 * Extra recovery lines for a pin mismatch. They are rendered by the CLI only:
 * the error message itself stays one line because the supervisor persists it.
 */
export function versionPinHint(
  error: ProjectVersionError,
  skipped?: string,
): string {
  const order = compareVersions(error.running, error.required);
  const direction =
    order > 0
      ? "this project pins an OLDER release; `crewplane update` only installs the latest release"
      : `this project requires a NEWER release; \`crewplane update\` installs the latest, which may not be ${error.required}`;
  const retained = `${safeRoot()}/${error.required}`;
  const lines = [
    `  pin:     requiredVersion in ${printablePath(error.policyPath)} (primary checkout; applies to every worktree)`,
  ];
  if (standaloneBinary())
    lines.push(`  binary:  ${printablePath(process.execPath)}`);
  lines.push(`  ${direction}`, `  retained: ${retained}`);
  if (skipped !== undefined) lines.push(`  dispatch: ${skipped}`);
  lines.push(
    `  cure:    install release ${error.required} into that directory (see docs/USAGE.md "Project version pins")`,
    '  details: docs/USAGE.md "Project version pins"',
  );
  return lines.join("\n");
}
/**
 * Hand a pinned project to the retained copy of its release. Returns a reason
 * when it declined, so the refusal can explain itself instead of contradicting
 * the hints above it. A successful exec never returns.
 */
export async function dispatchToPin(
  error: ProjectVersionError,
  requested: string,
): Promise<string | undefined> {
  // One hop per release is enough.
  if (process.env.CREWPLANE_DISPATCHED === error.required)
    return `already running on ${error.required}`;
  try {
    const identity = discoverProject(requested);
    let state: { running?: boolean; pid?: number; supervisorVersion?: string } =
      {};
    // A live owner may still be in the legacy directory of an older release.
    for (const directory of [
      controlDirectory(identity.primary),
      legacySupervisorDirectory(identity.store),
    ]) {
      try {
        // The legacy directory's mode is irrelevant to reading a version marker.
        if (directory !== legacySupervisorDirectory(identity.store))
          checkControlDirectory(directory);
        state = JSON.parse(
          await readFile(join(directory, "state.json"), "utf8"),
        ) as typeof state;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    // A live newer release owns this store; an older one must not touch it.
    if (
      state.running === true &&
      isProcessAlive(state.pid) &&
      typeof state.supervisorVersion === "string" &&
      compareVersions(state.supervisorVersion, error.required) > 0
    )
      return `supervisor ${state.supervisorVersion} owns this store`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unreadable state";
    return `project state is unusable (${reason})`;
  }
  let path: string | null;
  try {
    path = await dispatchTarget(error.required);
  } catch (failure) {
    return `release directory unavailable (${failure instanceof Error ? failure.message : "unknown"})`;
  }
  if (path === null) return `no verified ${error.required} under ${safeRoot()}`;
  // SAFETY: Bun provides process.execve at runtime but @types does not declare
  // it, so the shape is asserted and re-checked with typeof before it is called.
  const execve = (
    process as unknown as {
      execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never;
    }
  ).execve;
  if (typeof execve !== "function")
    return "this runtime cannot replace its own process image";
  console.error(
    `crewplane: running ${error.required} from ${printablePath(path)} for this pinned project`,
  );
  try {
    execve(path, [path, ...process.argv.slice(2)], {
      ...process.env,
      CREWPLANE_DISPATCHED: error.required,
    });
  } catch (error) {
    return `exec failed (${error instanceof Error ? error.message : "unknown"})`;
  }
}
/** `pin`: repoint the committed release pin at this release. */
export async function pinCommand(invocation: Invocation) {
  const { controlDir, policy, rest, root, store } = invocation;
  const opts = options(rest, ["--confirm"]);
  if (opts["--confirm"] !== undefined && opts["--confirm"] !== "true")
    throw new Error("Pin confirmation must be true");
  if (!policy.requiredVersion)
    throw new Error(
      "Project is not pinned; requiredVersion requires project policy version 2",
    );
  // The pin is exempt from the migration gate, so check both layouts.
  checkControlDirectory(controlDir);
  for (const candidate of [controlDir, legacySupervisorDirectory(store)]) {
    const state = (await optional(join(candidate, "state.json"))) as {
      running?: boolean;
      supervisorVersion?: string;
    } | null;
    if (state?.running || isLive(supervisorLiveness(candidate)))
      throw new Error(
        `Stop the supervisor${state?.supervisorVersion ? ` (${state.supervisorVersion})` : ""} before changing the project pin`,
      );
  }
  if (policy.requiredVersion === pkg.version)
    return output({
      version: 1,
      file: join(root, "crewplane.json"),
      from: pkg.version,
      to: pkg.version,
      changed: false,
    });
  if (opts["--confirm"] !== "true")
    throw new Error(
      `Repinning this project from ${policy.requiredVersion} to ${pkg.version} rewrites committed policy; rerun with --confirm true`,
    );
  const change = writeProjectPin(root, pkg.version);
  return output({
    version: 1,
    ...change,
    to: pkg.version,
    next: [
      "commit crewplane.json",
      "crewplane doctor",
      "crewplane configure --file PATH",
    ],
  });
}
