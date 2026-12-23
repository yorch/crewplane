import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type DoctorProblem, failureMessage } from "../doctor.ts";
import {
  inspectConfiguration,
  inspectControlWrites,
  inspectSupervisorFiles,
  roleNotice,
} from "../doctor-config.ts";
import { notAllowedNotice } from "../engine/scheduling.ts";
import { gitEnvironment, standaloneBinary } from "../environment.ts";
import { printablePath, unknownPolicyKeysNotice } from "../project.ts";
import { unsupervisedNotice, unsupervisedRunsIn } from "../run-ownership.ts";
import { readUpdateCache, releasesRoot, updateCachePath } from "../update.ts";
import {
  agents,
  type Invocation,
  notAllowedTasks,
  output,
  readConfig,
} from "./shared.ts";

/** Names allowed tasks that have no committed card, so cannot be assigned. */
const missingCardsNotice = async (
  root: string,
  directory: string,
  tasksPath: string,
): Promise<string | null> => {
  try {
    const { allowedTasks } = await readConfig(directory);
    if (!allowedTasks.length) return null;
    let committed = "";
    try {
      committed = execFileSync(
        "git",
        ["ls-tree", "--name-only", "HEAD", "--", `${tasksPath}/`],
        {
          cwd: root,
          env: gitEnvironment(),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: 64 * 1024 * 1024,
        },
      );
    } catch {
      // No commit yet: nothing is committed.
    }
    const cards = new Set(committed.split("\n"));
    const missing = allowedTasks.filter(
      (id) => !cards.has(`${tasksPath}/${id}.md`),
    );
    if (!missing.length) return null;
    return `${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ` and ${missing.length - 20} more` : ""} ${missing.length === 1 ? "is" : "are"} in allowedTasks but ${missing.length === 1 ? "has" : "have"} no committed task card. Write ${tasksPath}/ID.md, commit it, then assign it`;
  } catch {
    return null; // An unusable configuration is reported on its own.
  }
};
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
  // The instructions path comes from the policy, so it needs a usable one.
  const globalProblem =
    policyProblem === null && inspection.globalInstructionsProblem
      ? `${printablePath(policy.instructionsPath)}: ${inspection.globalInstructionsProblem}`
      : null;
  // A missing global file is reported at prompt time, not a hard failure.
  const excluded =
    boardProblem === null ? await notAllowedTasks(root, controlDir) : [];
  const unknownKeys =
    policyProblem === null ? unknownPolicyKeysNotice(root) : null;
  const cardless =
    policyProblem === null
      ? await missingCardsNotice(root, controlDir, policy.tasksPath)
      : null;
  const unfilled =
    policyProblem === null && inspection.config
      ? roleNotice(policy, inspection.config.lanes)
      : null;
  const warnings: DoctorProblem[] = [
    ...(unknownKeys
      ? [{ code: "POLICY_UNKNOWN_KEYS" as const, message: unknownKeys }]
      : []),
    ...(cardless
      ? [{ code: "TASK_CARDS_MISSING" as const, message: cardless }]
      : []),
    ...(globalProblem
      ? [
          {
            code: "INSTRUCTIONS_GLOBAL_UNAVAILABLE" as const,
            message: globalProblem,
          },
        ]
      : []),
    ...(excluded.length
      ? [
          {
            code: "TASKS_NOT_ALLOWED" as const,
            message: notAllowedNotice(excluded),
          },
        ]
      : []),
    ...(unfilled
      ? [{ code: "ROLE_UNFILLED" as const, message: unfilled }]
      : []),
    ...(existsSync(join(root, "crewplane.json"))
      ? []
      : [
          {
            code: "POLICY_MISSING" as const,
            message:
              "crewplane.json does not exist, so the default roles and paths apply. If the project had one, restore it; otherwise run crewplane init",
          },
        ]),
  ];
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
