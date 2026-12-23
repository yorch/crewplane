import { execFileSync } from "node:child_process";
import { type DoctorProblem, failureMessage } from "../doctor.ts";
import {
  inspectConfiguration,
  inspectControlWrites,
  inspectSupervisorFiles,
} from "../doctor-config.ts";
import { projectWarnings } from "../doctor-warnings.ts";
import { standaloneBinary } from "../environment.ts";
import { printablePath } from "../project.ts";
import { unsupervisedNotice, unsupervisedRunsIn } from "../run-ownership.ts";
import { readUpdateCache, releasesRoot, updateCachePath } from "../update.ts";
import { agents, type Invocation, output } from "./shared.ts";

export async function doctorCommand(invocation: Invocation) {
  const {
    boardProblem,
    controlDir,
    identity,
    policy,
    policyProblem,
    rest,
    root,
    store,
  } = invocation;
  if (rest.length) throw new Error("doctor takes no options");
  const inspection = await inspectConfiguration({
    root,
    store,
    controlDir,
    instructionsPath: policy.instructionsPath,
  });
  const supervision = inspectSupervisorFiles({
    store,
    controlDir,
    identity,
    legacyLayout: inspection.legacyLayout,
  });
  // A supervised agent's sandbox may rightly forbid it to write there.
  const unwritable = process.env.CREWPLANE_HEADLESS_LANE
    ? null
    : await inspectControlWrites(controlDir);
  const leftRunning = unsupervisedNotice(unsupervisedRunsIn(controlDir));
  // `configure` would be refused too, so do not suggest it for a mismatch.
  // Agents and the supervisor read the whole board: one bad record stops both.
  let recordProblem: string | null = null;
  if (boardProblem === null && policyProblem === null)
    await agents(["board"], root).catch((error) => {
      recordProblem = failureMessage(error, "The board cannot be read");
    });
  const unbound = supervision.some((p) => p.code === "BINDING_INVALID");
  const problems: DoctorProblem[] = [
    ...(policyProblem === null
      ? []
      : [{ code: "POLICY_INVALID" as const, message: policyProblem }]),
    ...(boardProblem === null
      ? []
      : [
          {
            code: "STORE_UNREADABLE" as const,
            message: `${boardProblem}: agents cannot use it either. ${boardProblem.includes("inspect it") ? "Repair that record" : "Restore access to it"}; pause, cancel, stop and status work without it`,
          },
        ]),
    ...(recordProblem === null
      ? []
      : [{ code: "BOARD_INVALID" as const, message: recordProblem }]),
    ...(leftRunning === null
      ? []
      : [{ code: "AGENTS_UNSUPERVISED" as const, message: leftRunning }]),
    ...(unwritable === null ? [] : [unwritable]),
    ...supervision,
    ...inspection.configProblems.filter(
      (p) => !(unbound && p.code === "CONFIG_MISSING"),
    ),
  ];
  const { legacyLayout, configState } = inspection;
  // Retention failures only reach the update cache; surface them here, since a
  // silently stalled self-update is otherwise invisible.
  let updateCache: Awaited<ReturnType<typeof readUpdateCache>> = {
    version: 1,
  };
  try {
    updateCache = await readUpdateCache(updateCachePath(process.env));
  } catch (error) {
    problems.push({
      code: "CACHE_DIR_INVALID",
      message: failureMessage(error, "Update cache directory is invalid"),
    });
  }
  let releases: string;
  try {
    releases = printablePath(releasesRoot());
  } catch (error) {
    releases = `(unavailable: ${error instanceof Error ? error.message : "invalid environment"})`;
    problems.push({
      code: "RELEASES_ROOT_INVALID",
      message: failureMessage(error, "Releases directory is invalid"),
    });
  }
  let git: string | null = null;
  try {
    git = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch {
    // Project discovery already ran git, so this is not expected to fail.
  }
  problems.push(...inspection.binaryProblems);
  const { harnesses, defaultBinary } = inspection;
  const { warnings, globalProblem } = await projectWarnings({
    root,
    policy,
    policyUsable: policyProblem === null,
    boardUsable: boardProblem === null,
    inspection,
  });
  process.exitCode = problems.length ? 2 : 0;
  return output({
    version: 1,
    ok: problems.length === 0,
    problems,
    warnings,
    update: {
      latest: updateCache.latest ?? null,
      lastAttemptAt: updateCache.lastAttemptAt ?? null,
      error: updateCache.error ?? null,
      retainedReleases: releases,
    },
    root,
    git,
    runtime: standaloneBinary() ? "compiled" : "bun",
    controlDirectory: controlDir,
    legacyLayout: legacyLayout
      ? "present: run `crewplane migrate` (legacy state is not being used)"
      : "none",
    config: configState,
    defaultBinary,
    harnesses,
    globalInstructions:
      globalProblem ?? (policyProblem === null ? "ok" : "not-checked"),
    providerCredentials: "not-probed",
    servicesStarted: false,
  });
}
