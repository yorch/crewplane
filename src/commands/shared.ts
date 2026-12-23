import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Board, Config } from "../contracts.ts";
import { main as agents } from "../engine/agents.ts";
import { taskAllowed } from "../engine/scheduling.ts";
import { validateConfig } from "../engine/supervisor.ts";
import { escapeJsonText } from "../migrate.ts";
import { invalidPrivateState } from "../private-json.ts";
import { type ProjectPolicy, printablePath } from "../project.ts";

/** What the gates in cli.ts established for one command inside a project. */
export interface Invocation {
  command: string;
  rest: string[];
  /** Where the operator is: the working directory or `--project`. */
  requested: string;
  store: string;
  gitCommon: string;
  /** Primary project root. */
  root: string;
  policy: ProjectPolicy;
  identity: { primaryRoot: string; gitCommon: string };
  /** This release's private control directory; empty for `init`. */
  controlDir: string;
  /** Where the command acts: `controlDir`, or a live older release's directory. */
  directory: string;
  /** Other directories a halting verb is queued in as well. */
  also: string[];
  unverifiedLegacyDirectory: string | undefined;
  /** The release pin does not match and the command runs regardless. */
  bypassedPin: boolean;
  /** Why the committed policy is unusable, for a command that runs without it. */
  policyProblem: string | null;
  /** Why the board is unusable, for a command that runs without it. */
  boardProblem: string | null;
}

/** The coordination board's commands; every CLI module reaches them from here. */
export { agents };

/**
 * Agent-controlled text can reach reports; JSON output never carries raw
 * bidirectional, zero-width, line-separator or C1 characters that could spoof
 * a terminal.
 */
export const output = (value: unknown) =>
  console.log(
    typeof value === "string"
      ? value
      : escapeJsonText(JSON.stringify(value, null, 2)),
  );
export const optional = async (path: string) => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(invalidPrivateState(path));
  }
};
export const unknownAgent = (lane: string, known: string[]) =>
  new Error(
    `Unknown configured agent ${printablePath(lane)}; configured: ${known.map(printablePath).join(", ")}`,
  );
export const readConfig = async (directory: string) => {
  const config = await optional(join(directory, "config.json"));
  if (config === null)
    throw new Error(
      "Project is not configured; run crewplane setup (or crewplane configure --file PATH with your own file)",
    );
  return validateConfig(config as Config);
};
/**
 * Open tasks that an enabled agent owns and the installed allowlist excludes;
 * `scheduled` is one to judge even without an owner. Advice only, so whatever
 * cannot be read excludes nothing.
 */
export const notAllowedTasks = async (
  root: string,
  directory: string,
  scheduled?: string,
): Promise<string[]> => {
  try {
    const config = await readConfig(directory);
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
};
/** Read an operator-named input file, naming it when it does not exist. */
export const readInput = async (path: string) => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT")
      throw new Error(`file not found: ${printablePath(path)}`);
    if (code === "EISDIR")
      throw new Error(`not a file (a directory): ${printablePath(path)}`);
    throw error;
  }
};
export function options(args: string[], allowed: string[]) {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      value = args[i + 1];
    if (!key || !allowed.includes(key))
      throw new Error(
        `Invalid command options: unexpected ${printablePath(String(key))}`,
      );
    // Free text may start with "--"; only another option means it was omitted.
    if (
      value === undefined ||
      (key === "--text" ? allowed.includes(value) : value.startsWith("--"))
    )
      throw new Error(`Invalid command options: ${key} requires a value`);
    if (key in result)
      throw new Error(`Invalid command options: ${key} given twice`);
    result[key] = value;
  }
  return result;
}
export function flags(args: string[], allowed: string[]) {
  const result = new Set<string>();
  for (const arg of args) {
    if (!allowed.includes(arg))
      throw new Error(
        `Invalid command options: unexpected ${printablePath(arg)}`,
      );
    if (result.has(arg))
      throw new Error(`Invalid command options: ${arg} given twice`);
    result.add(arg);
  }
  return result;
}
