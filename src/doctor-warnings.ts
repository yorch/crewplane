/**
 * What `crewplane doctor` warns about besides problems, shared with the
 * dashboard's Setup view so that the two cannot disagree. Advice only: whatever
 * cannot be read is left out, because the problem list reports it.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Board, Config } from "./contracts.ts";
import type { DoctorProblem } from "./doctor.ts";
import { type ConfigInspection, roleNotice } from "./doctor-config.ts";
import { main as agents } from "./engine/agents.ts";
import { notAllowedNotice, taskAllowed } from "./engine/scheduling.ts";
import { validateConfig } from "./engine/supervisor.ts";
import { gitEnvironment } from "./environment.ts";
import {
  type ProjectPolicy,
  printablePath,
  unknownPolicyKeysNotice,
} from "./project.ts";

/**
 * Open tasks that an enabled agent owns and the allowlist of `config` excludes;
 * `scheduled` is one to judge even without an owner.
 */
export async function tasksNotAllowed(
  root: string,
  config: Config,
  scheduled?: string,
): Promise<string[]> {
  try {
    const board = (await agents(["board"], root)) as Board;
    const open = board.tasks.filter(
      (task) =>
        !task.accepted &&
        task.status?.state !== "ready" &&
        config.lanes[task.assignment.owner]?.enabled,
    );
    const ids = open.map((task) => task.task);
    if (scheduled && !board.tasks.some((task) => task.task === scheduled))
      ids.push(scheduled);
    return ids.filter((id) => taskAllowed(id, null, config) === false).sort();
  } catch {
    return [];
  }
}

/** Names allowed tasks that have no committed card, so cannot be assigned. */
function missingCardsNotice(
  root: string,
  allowedTasks: string[],
  tasksPath: string,
): string | null {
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
}

/** The installed configuration, or null when it cannot be used. */
function usableConfig(inspection: ConfigInspection) {
  try {
    return inspection.config
      ? validateConfig(inspection.config as Config)
      : null;
  } catch {
    return null;
  }
}

export async function projectWarnings(input: {
  root: string;
  policy: ProjectPolicy;
  policyUsable: boolean;
  boardUsable: boolean;
  inspection: ConfigInspection;
}): Promise<{ warnings: DoctorProblem[]; globalProblem: string | null }> {
  const { root, policy, policyUsable, boardUsable, inspection } = input;
  const config = usableConfig(inspection);
  // The instructions path comes from the policy, so it needs a usable one.
  // A missing global file is reported at prompt time, not a hard failure.
  const globalProblem =
    policyUsable && inspection.globalInstructionsProblem
      ? `${printablePath(policy.instructionsPath)}: ${inspection.globalInstructionsProblem}`
      : null;
  const excluded =
    boardUsable && config ? await tasksNotAllowed(root, config) : [];
  const found: [DoctorProblem["code"], string | null][] = [
    [
      "POLICY_UNKNOWN_KEYS",
      policyUsable ? unknownPolicyKeysNotice(root) : null,
    ],
    [
      "TASK_CARDS_MISSING",
      policyUsable && config
        ? missingCardsNotice(root, config.allowedTasks, policy.tasksPath)
        : null,
    ],
    ["INSTRUCTIONS_GLOBAL_UNAVAILABLE", globalProblem],
    ["TASKS_NOT_ALLOWED", excluded.length ? notAllowedNotice(excluded) : null],
    [
      "ROLE_UNFILLED",
      policyUsable && inspection.config
        ? roleNotice(policy, inspection.config.lanes)
        : null,
    ],
    [
      "POLICY_MISSING",
      existsSync(join(root, "crewplane.json"))
        ? null
        : "crewplane.json does not exist, so the default roles and paths apply. If the project had one, restore it; otherwise run crewplane init",
    ],
  ];
  return {
    warnings: found.flatMap(([code, message]) =>
      message ? [{ code, message }] : [],
    ),
    globalProblem,
  };
}
