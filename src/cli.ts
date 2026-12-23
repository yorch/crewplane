import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { assertRoadmapFormat, snapshot } from "./board.ts";
import type { Board, Config, State } from "./contracts.ts";
import {
  bindControl,
  checkBinding,
  checkControlDirectory,
  controlDirectory,
  ensureControlDirectory,
  legacySupervisorDirectory,
  rebindControl,
} from "./control.ts";
import { type DoctorProblem, failureMessage } from "./doctor.ts";
import {
  inspectConfiguration,
  inspectSupervisorFiles,
  roleNotice,
} from "./doctor-config.ts";
import { main as agents } from "./engine/agents.ts";
import { control } from "./engine/control-policy.ts";
import { isNarrowingAction, queueControl } from "./engine/control-queue.ts";
import { createDashboard, newSessionToken } from "./engine/dashboard.ts";
import { endedOutcome, endUnsupervisedRuns } from "./engine/end-runs.ts";
import type {
  EvidenceCaptureInput,
  EvidenceRunInput,
} from "./engine/evidence/contract.ts";
import { createEvidenceStore } from "./engine/evidence/store.ts";
import { notAllowedNotice, taskAllowed } from "./engine/scheduling.ts";
import { serve, validateConfig } from "./engine/supervisor.ts";
import { monitorMain } from "./engine/watch.ts";
import { watchdogMain } from "./engine/watchdog/runner.ts";
import { gitEnvironment, standaloneBinary } from "./environment.ts";
import { commandHelp, controlVerbs, help } from "./help.ts";
import { ignoresHangup, isProcessAlive } from "./liveness.ts";
import {
  describeAdoption,
  escapeJsonText,
  isLive,
  migrateControl,
  readBoundedJson,
  resolveControlTarget,
  supervisorLiveness,
} from "./migrate.ts";
import { invalidPrivateState } from "./private-json.ts";
import {
  defaultPolicy,
  discoverProject,
  type ProjectPolicy,
  ProjectVersionError,
  policyError,
  printablePath,
  projectPolicy,
  unknownPolicyKeysNotice,
  writeProjectPin,
} from "./project.ts";
import { recoverControl } from "./recover.ts";
import { unsupervisedNotice, unsupervisedRunsIn } from "./run-ownership.ts";
import { runSetup, terminalIO } from "./setup/command.ts";
import { loadPrior } from "./setup/epochs.ts";
import {
  applyPolicyRoles,
  installConfig,
  stoppedProblem,
} from "./setup/install.ts";
import { makeStyle, shouldColor } from "./setup/style.ts";
import {
  compareVersions,
  dispatchTarget,
  isReleaseBuild,
  liveSupervisorRegistrations,
  readUpdateCache,
  releasesRoot,
  runUpdate,
  scheduleAutoUpdate,
  shouldScheduleUpdate,
  supervisorRunning,
  updateCachePath,
  updateTarget,
} from "./update.ts";

/**
 * Agent-controlled text can reach reports; JSON output never carries raw
 * bidirectional, zero-width, line-separator or C1 characters that could spoof
 * a terminal.
 */
const output = (value: unknown) =>
  console.log(
    typeof value === "string"
      ? value
      : escapeJsonText(JSON.stringify(value, null, 2)),
  );
const optional = async (path: string) => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(invalidPrivateState(path));
  }
};
const unknownAgent = (lane: string, known: string[]) =>
  new Error(
    `Unknown configured agent ${printablePath(lane)}; configured: ${known.map(printablePath).join(", ")}`,
  );
const readConfig = async (directory: string) => {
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
const notAllowedTasks = async (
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
/** Read an operator-named input file, naming it when it does not exist. */
const readInput = async (path: string) => {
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
function options(args: string[], allowed: string[]) {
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
function flags(args: string[], allowed: string[]) {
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
/** Options each control verb accepts besides `controlOptions`. */
const verbOptions: Record<string, string[]> = {
  pause: ["--lane", "--all"],
  resume: ["--lane", "--all"],
  stop: ["--cancel-active"],
  rollout: [],
  cancel: ["--lane", "--run", "--all"],
  retry: ["--lane", "--task", "--confirm-cleanup", "--new-session", "--text"],
  resolve: ["--lane", "--task", "--pause", "--approve", "--deny", "--text"],
  nudge: ["--lane", "--task", "--text"],
};
const controlOptions = [
  "--wait",
  "--expect-rev",
  "--expect-run",
  "--expect-session",
];
const booleanOptions = [
  "--all",
  "--cancel-active",
  "--confirm-cleanup",
  "--new-session",
  "--approve",
  "--deny",
];
function requireTrue(opts: Record<string, string>, names: string[]) {
  for (const name of names)
    if (opts[name] !== undefined && opts[name] !== "true")
      throw new Error(
        `${name} takes an explicit true (got ${printablePath(opts[name])})`,
      );
}
function controlOptionsFor(verb: string, args: string[]) {
  const all = [...Object.values(verbOptions).flat(), ...controlOptions];
  const opts = options(args, all);
  for (const key of Object.keys(opts))
    if (!controlOptions.includes(key) && !verbOptions[verb]?.includes(key))
      throw new Error(`${key} does not apply to ${verb}`);
  requireTrue(opts, booleanOptions);
  return opts;
}
/** What a control the policy refused is missing, in the operator's terms. */
function controlProblem(verb: string, opts: Record<string, string>): string {
  const lane = opts["--lane"] !== undefined;
  const need = (names: string[]) => {
    const missing = names.filter((name) => opts[name] === undefined);
    return missing.length ? `${verb} needs ${missing.join(" and ")}` : null;
  };
  let problem: string | null = null;
  if (verb === "pause" || verb === "resume") {
    if (lane === (opts["--all"] !== undefined))
      problem = `${verb} needs exactly one of --lane ID or --all true`;
  } else if (verb === "cancel") {
    if (opts["--all"] === undefined) problem = need(["--lane", "--run"]);
    else if (lane || opts["--run"] !== undefined)
      problem = "cancel --all true cannot be combined with --lane or --run";
  } else if (verb === "retry") {
    const fresh = opts["--new-session"] !== undefined;
    const cleanup = opts["--confirm-cleanup"] !== undefined;
    problem = need(
      fresh
        ? ["--lane", "--task", "--text"]
        : cleanup
          ? ["--lane", "--text"]
          : ["--lane"],
    );
    if (!problem && fresh && cleanup)
      problem = "--new-session cannot be combined with --confirm-cleanup";
    if (!problem && !fresh && !cleanup && opts["--task"] !== undefined)
      problem =
        "--task applies to retry only with --new-session true or --confirm-cleanup true";
  } else if (verb === "resolve") {
    const decisions = ["--approve", "--deny"].filter(
      (name) => opts[name] !== undefined,
    ).length;
    const missing = ["--lane", "--pause", "--text"].filter(
      (name) => opts[name] === undefined,
    );
    if (decisions === 0) missing.push("--approve true or --deny true");
    if (decisions === 2)
      problem = "resolve takes only one of --approve true or --deny true";
    else if (missing.length) problem = `resolve needs ${missing.join(" and ")}`;
  } else if (verb === "nudge") problem = need(["--lane", "--text"]);
  return `${problem ?? `${verb} was given a value it cannot accept (check the agent ID, task ID, run, pause ID and text)`}\n${commandHelp(verb)}`;
}
/** The command `--help` or `help COMMAND` asks about, else null. */
function helpRequest(command: string, rest: string[]): string | null {
  if (command === "help")
    return rest[0]?.startsWith("-") ? "" : (rest[0] ?? "");
  return rest.some(
    (arg, i) => (arg === "--help" || arg === "-h") && rest[i - 1] !== "--text",
  )
    ? command
    : null;
}
/** Keep runtime state out of `git add -A`, however the store came to exist. */
async function excludeRuntimeState(common: string) {
  const exclude = join(common, "info/exclude");
  await mkdir(dirname(exclude), { recursive: true });
  const prior = await readFile(exclude, "utf8").catch(() => "");
  const missing = ["/.crewplane-state/", "/.crewplane-local/"].filter(
    (line) => !prior.split("\n").includes(line),
  );
  if (missing.length)
    await appendFile(
      exclude,
      `${prior === "" || prior.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`,
    );
}
/** Names what was typed and, when one is close, the command that was meant. */
function unknownCommand(typed: string): Error {
  const near = [...projectCommands, "update"].find(
    (name) =>
      typed.length > 2 && (name.startsWith(typed) || oneEditApart(typed, name)),
  );
  const what = typed.startsWith("-") ? "Unknown option" : "Unknown command";
  return new Error(
    `${what} ${printablePath(typed.slice(0, 60))}.${near ? ` Did you mean ${near}?` : ""} Run crewplane --help.`,
  );
}
/** One letter added, missing, changed or swapped with its neighbour. */
function oneEditApart(a: string, b: string): boolean {
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  const [x, y] = [a.slice(start), b.slice(start)];
  return (
    x.slice(1) === y ||
    x === y.slice(1) ||
    x.slice(1) === y.slice(1) ||
    (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2))
  );
}
/** These only observe or halt, so an unusable policy must not block them. */
const policyFreeCommands = new Set([
  "status",
  "stop",
  "pause",
  "cancel",
  "doctor",
]);
/** These must work when the board cannot be read: agents may be running. */
const boardFreeCommands = new Set([
  ...policyFreeCommands,
  "dashboard",
  "recover",
]);
/** Why crewplane.json cannot be loaded at all (release pin aside), else null. */
const knownCommands = new Set([
  "init",
  "doctor",
  "configure",
  "setup",
  "agents",
  "task",
  "agent",
  "start",
  "status",
  "pause",
  "resume",
  "retry",
  "nudge",
  "stop",
  "rollout",
  "resolve",
  "cancel",
  "dashboard",
  "evidence",
  "monitor",
  "watchdog",
  "migrate",
  "recover",
]);
const projectCommands = new Set([...knownCommands, "pin"]);
/**
 * Best-effort background check. It never delays or fails a foreground command
 * and never replaces the executable while long-lived work or any live
 * supervisor is present.
 */
async function autoUpdate(command: string) {
  if (!knownCommands.has(command)) return;
  const environment = process.env,
    releaseMarked = isReleaseBuild(),
    execPath = process.execPath;
  const target = updateTarget(releaseMarked, execPath, environment);
  if (target === null) return;
  const now = new Date();
  const cache = await readUpdateCache(updateCachePath(environment));
  if (
    !shouldScheduleUpdate({
      command,
      environment,
      releaseMarked,
      execPath,
      cache,
      now,
      supervisorLive: false,
    })
  )
    return;
  if (await supervisorRunning(environment)) return;
  await scheduleAutoUpdate({ target, environment, now });
}
type ProjectContext = {
  store: string;
  gitCommonDir: string;
  projectRoot: string;
};
/**
 * Commands that must still run when the binary does not match the project pin:
 * every operator safety and authority verb (halting, cancelling, resolving a
 * decision, repointing a stale pin). Note every other project command stays
 * blocked. Queued verbs are interpreted by the running supervisor's release.
 */
const pinMismatchBypass = new Set([
  "pause",
  "resume",
  "stop",
  "cancel",
  "resolve",
  "pin",
]);
/** Why the last pin mismatch could not hand off, for the refusal to explain. */
let dispatchSkip: string | undefined;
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
function versionPinHint(error: ProjectVersionError, skipped?: string): string {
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
async function dispatchToPin(
  error: ProjectVersionError,
  command: string,
  requested: string,
): Promise<string | undefined> {
  // `pin` must repoint at this release, and one hop per release is enough.
  if (command === "pin") return undefined;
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
async function main() {
  const args = process.argv.slice(2);
  // A `--text` value is free text, never the global option.
  const global = (match: (arg: string) => boolean) =>
    args.findIndex((arg, i) => args[i - 1] !== "--text" && match(arg));
  if (global((arg) => arg.startsWith("--project=")) >= 0)
    throw new Error("Use --project PATH (a space, not =)");
  const projectIndex = global((arg) => arg === "--project");
  let requested = process.cwd();
  if (projectIndex >= 0) {
    const path = args[projectIndex + 1];
    if (!path || path.startsWith("--"))
      throw new Error("--project requires a path");
    requested = resolve(path);
    args.splice(projectIndex, 2);
    if (global((arg) => arg === "--project") >= 0)
      throw new Error("--project given twice");
  }
  const [command = "--help", ...rest] = args;
  if (command === "--help" || command === "-h") return output(help);
  if (command === "--version" || command === "-v") return output(pkg.version);
  const topic = helpRequest(command, rest);
  if (topic !== null) {
    if (topic === "") return output(help);
    if (topic === "agents") return output(await agents(["help"]));
    const usage = commandHelp(topic);
    if (usage === null) throw unknownCommand(topic);
    return output(usage);
  }
  if (command !== "update" && !projectCommands.has(command))
    throw unknownCommand(command);
  // A supervised child may only observe and use the board; every verb that
  // configures, starts, controls, migrates, pins or updates is refused.
  if (process.env.CREWPLANE_HEADLESS_LANE) {
    const observing =
      ["agents", "evidence", "monitor", "status", "doctor"].includes(command) ||
      (["task", "agent"].includes(command) &&
        rest.length === 1 &&
        rest[0] === "list");
    if (!observing)
      throw new Error("This command is unavailable to headless agents");
  }
  if (
    (command === "task" || command === "agent") &&
    !(rest.length === 1 && rest[0] === "list")
  )
    throw new Error(`Use crewplane ${command} list`);
  if (command === "update") {
    const set = flags(rest, ["--check", "--auto", "--force"]);
    if (set.has("--check") && set.has("--auto"))
      throw new Error("--check and --auto are mutually exclusive");
    if (set.has("--auto")) {
      await runUpdate({ current: pkg.version, auto: true }).catch(() => {});
      return;
    }
    try {
      return output(
        await runUpdate({
          current: pkg.version,
          checkOnly: set.has("--check"),
          ...(set.has("--force") ? { safeToReplace: async () => true } : {}),
        }),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Update failed";
      console.error(`crewplane: ${reason}`);
      output({
        version: 1,
        status: "failed",
        current: pkg.version,
        checkedAt: new Date().toISOString(),
        reason,
      });
      process.exitCode = 1;
      return;
    }
  }
  let ctx: ProjectContext;
  let policy: ProjectPolicy;
  let bypassedPin = false;
  let policyProblem: string | null = null;
  let boardProblem: string | null = null;
  // A dry-run migration must not prepare the store or schedule an update.
  const dryMigration = command === "migrate" && rest.includes("--dry-run");
  try {
    if (dryMigration) {
      const found = discoverProject(requested);
      ctx = {
        store: found.store,
        gitCommonDir: found.common,
        projectRoot: found.primary,
      };
    } else
      try {
        ctx = (await agents(["init"], requested)) as ProjectContext;
      } catch (error) {
        if (!boardFreeCommands.has(command)) throw error;
        const found = discoverProject(requested, { lenientStore: true });
        // A pin mismatch or an unusable policy is handled below, as ever.
        projectPolicy(found.primary);
        const { code } = error as NodeJS.ErrnoException;
        if (error instanceof ProjectVersionError || !code) throw error;
        ctx = {
          store: found.store,
          gitCommonDir: found.common,
          projectRoot: found.primary,
        };
        boardProblem = `the project board ${printablePath(found.store)} cannot be used (${code})`;
        if (command !== "doctor")
          console.error(
            `crewplane: ${boardProblem}; running ${command} without it. Run crewplane doctor`,
          );
      }
    policy = projectPolicy(ctx.projectRoot);
    // Only verbs that read or prepare the board: halting is never refused.
    if (
      [
        "init",
        "setup",
        "configure",
        "start",
        "dashboard",
        "agents",
        "task",
        "agent",
        "monitor",
      ].includes(command)
    )
      assertRoadmapFormat(policy.roadmapFormat);
  } catch (error) {
    const pinned = error instanceof ProjectVersionError;
    if (pinned) dispatchSkip = await dispatchToPin(error, command, requested);
    const identity = discoverProject(requested, {
      lenientStore: boardFreeCommands.has(command),
    });
    policyProblem = policyError(identity.primary);
    // Neither an edited policy nor a replaced binary may lock the operator out
    // of halting live work; `pin` exists to resolve a mismatch. Widening verbs
    // stay closed. Under a pin, doctor keeps reporting the pin.
    if (
      policyProblem === null
        ? !(pinned && pinMismatchBypass.has(command))
        : !policyFreeCommands.has(command) || (pinned && command === "doctor")
    )
      throw error;
    ctx = {
      store: identity.store,
      gitCommonDir: identity.common,
      projectRoot: identity.primary,
    };
    if (policyProblem === null) {
      policy = projectPolicy(identity.primary, { checkVersion: false });
      bypassedPin = true;
      if (command !== "pin")
        console.error(
          `crewplane: queuing ${command} despite the release mismatch; every other project command stays blocked`,
        );
    } else {
      policy = defaultPolicy;
      if (command !== "doctor")
        console.error(
          `crewplane: ${policyProblem}; running ${command} anyway because it only observes or halts. Run crewplane doctor`,
        );
    }
  }
  // Only a prepared store (no fallback above) is known to exist.
  if (
    !dryMigration &&
    !bypassedPin &&
    policyProblem === null &&
    boardProblem === null
  )
    // A read-only .git must not break the command; `init` reports it.
    await excludeRuntimeState(ctx.gitCommonDir).catch((error) => {
      if (command === "init") throw error;
    });
  const common = ctx.gitCommonDir,
    root = ctx.projectRoot;
  // Control plane: private per-user directory, never inside the project store.
  // Derived lazily so a bad CREWPLANE_STATE_DIR cannot break `init`.
  const controlDir = command === "init" ? "" : controlDirectory(root);
  const identity = { primaryRoot: root, gitCommon: common };
  const halting = command === "status" || isNarrowingAction(command);
  // Resolved lazily: `directory` is only final after the control-target gate.
  const installTarget = {
    root,
    policy,
    store: ctx.store,
    get directory() {
      return directory;
    },
    identity,
  };
  let directory = controlDir;
  let also: string[] = [];
  let unverifiedLegacyDirectory: string | undefined;
  // Exempt: they never touch supervisor state, or they report/repair the layout.
  if (!["init", "migrate", "pin", "doctor"].includes(command)) {
    // Fails closed while an older in-store layout exists (halting verbs excepted).
    const target = resolveControlTarget(ctx.store, controlDir, command);
    directory = target.directory;
    also = target.also ?? [];
    unverifiedLegacyDirectory = target.unverifiedLegacy;
    if (target.warning) console.error(target.warning);
    if (directory === controlDir) {
      checkControlDirectory(directory);
      if (halting)
        for (const live of await liveSupervisorRegistrations())
          if (
            live.store === ctx.store &&
            live.control !== undefined &&
            live.control !== controlDir
          )
            console.error(
              `crewplane: a live supervisor (PID ${live.pid}) uses control directory ${printablePath(live.control)}, not ${printablePath(controlDir)}; rerun with the environment it was started with (CREWPLANE_STATE_DIR, XDG_STATE_HOME, HOME)`,
            );
      if (!["agents", "task", "evidence", "monitor"].includes(command)) {
        try {
          checkBinding(ctx.store, controlDir, identity, {
            narrowing: isNarrowingAction(command),
          });
        } catch (error) {
          // Read-only status may report the mismatch; a verb that would queue
          // into a directory no supervisor reads must not pretend to halt.
          const observing =
            command === "status" ||
            (boardProblem !== null &&
              (command === "dashboard" || command === "recover"));
          if (!observing) throw error;
          console.error(
            `crewplane: ${error instanceof Error ? error.message : "control binding mismatch"}`,
          );
        }
      }
    }
  }
  if (!policy.requiredVersion && !dryMigration && policyProblem === null)
    await autoUpdate(command).catch(() => {});
  if (command === "pin") {
    const opts = options(rest, ["--confirm"]);
    if (opts["--confirm"] !== undefined && opts["--confirm"] !== "true")
      throw new Error("Pin confirmation must be true");
    if (!policy.requiredVersion)
      throw new Error(
        "Project is not pinned; requiredVersion requires project policy version 2",
      );
    // The pin is exempt from the migration gate, so check both layouts.
    checkControlDirectory(controlDir);
    for (const candidate of [
      controlDir,
      legacySupervisorDirectory(ctx.store),
    ]) {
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
  if (command === "migrate") {
    let dryRun = false,
      discardLegacy = false,
      rebind = false,
      acceptConfig: string | undefined;
    const ignorePids: number[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--dry-run" && !dryRun) dryRun = true;
      else if (arg === "--discard-legacy" && !discardLegacy)
        discardLegacy = true;
      else if (arg === "--rebind" && !rebind) rebind = true;
      else if (
        arg === "--ignore-pid" &&
        /^[1-9]\d{0,9}$/.test(rest[i + 1] ?? "") &&
        Number(rest[i + 1]) > 1
      ) {
        ignorePids.push(Number(rest[i + 1]));
        i++;
      } else if (
        arg === "--accept-config" &&
        /^[a-f0-9]{64}$/.test(rest[i + 1] ?? "") &&
        acceptConfig === undefined
      ) {
        acceptConfig = rest[i + 1];
        i++;
      } else if (arg === "--accept-config" && acceptConfig === undefined)
        throw new Error(
          "--accept-config needs the 64-hex digest printed by crewplane migrate --dry-run",
        );
      else if (arg === "--ignore-pid")
        throw new Error("--ignore-pid needs a process ID greater than 1");
      else
        throw new Error(
          `Invalid command options: unexpected ${printablePath(String(arg))}`,
        );
    }
    if (
      [discardLegacy, rebind, acceptConfig !== undefined].filter(Boolean)
        .length > 1
    )
      throw new Error(
        "--discard-legacy, --rebind and --accept-config are mutually exclusive",
      );
    for (const pid of ignorePids)
      console.error(
        `crewplane: treating PID ${pid} as not a supervisor (--ignore-pid)`,
      );
    if (rebind) {
      if (dryRun) throw new Error("--rebind has no dry run");
      return output({
        version: 1,
        status: await rebindControl(ctx.store, controlDir, identity),
        to: controlDir,
      });
    }
    const report = await migrateControl({
      store: ctx.store,
      control: controlDir,
      root,
      identity,
      dryRun,
      discardLegacy,
      ignorePids,
      acceptConfig,
    });
    for (const claim of report.ignoredLivenessClaims)
      console.error(`crewplane: ignoring legacy liveness claim: ${claim}`);
    if (dryRun && !discardLegacy && report.from) {
      console.error(
        `crewplane: review everything below; only these canonical files are adopted:\n${describeAdoption(report, { root, store: ctx.store })}`,
      );
      if (Object.keys(report.files).length)
        console.error(
          `crewplane: digest ${report.digest}; adopt exactly this with \`crewplane migrate --accept-config ${report.digest}\``,
        );
    }
    return output(report);
  }
  if (command === "init") {
    if (rest.length) throw new Error("init takes no options");
    try {
      await writeFile(
        join(root, "crewplane.json"),
        `${JSON.stringify(defaultPolicy, null, 2)}\n`,
        { flag: "wx" },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await mkdir(join(root, policy.tasksPath), { recursive: true });
    return output({
      version: 1,
      root,
      store: ctx.store,
      configuration: "crewplane.json",
      running: false,
      next: ["crewplane setup", "crewplane doctor", "crewplane start"],
    });
  }
  if (command === "agents") {
    const result = await agents(rest, requested);
    if (["assign", "schedule"].includes(rest[0] ?? "")) {
      const id = rest[rest.indexOf("--task") + 1] ?? "";
      if ((await notAllowedTasks(root, directory, id)).includes(id))
        console.error(`crewplane: ${notAllowedNotice([id])}`);
    }
    return output(result);
  }
  if (command === "task" && rest.length === 1 && rest[0] === "list") {
    const board = (await agents(["board"], root)) as Board;
    // Cards nobody was assigned yet are no board records; name them too.
    const known = new Set(board.tasks.map((task) => task.task));
    const cards = await snapshot(root).catch(() => null);
    return output({
      ...board,
      unassigned:
        cards?.tasks
          .filter((task) => task.state === "todo" && !known.has(task.id))
          .map(({ id, title, owner }) => ({ task: id, title, owner })) ?? null,
    });
  }
  if (command === "agent" && rest.length === 1 && rest[0] === "list")
    return output((await snapshot(root)).headless);
  if (command === "configure") {
    const opts = options(rest, ["--file"]);
    if (!opts["--file"]) throw new Error("configure requires --file PATH");
    const text = await readInput(resolve(requested, opts["--file"]));
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error("Configuration file is not valid JSON");
    }
    if (!value?.binary && !value?.binaries && value?.config && value?.mode)
      throw new Error(
        "This file is a setup report, not a configuration. Run setup again with --out FILE to write the configuration, then run configure --file FILE",
      );
    if (!value?.binary && !value?.binaries)
      throw new Error(
        'Configuration needs "binary" or "binaries": the absolute path of each harness CLI (see docs/USAGE.md "Configure explicit execution")',
      );
    const config = await installConfig(value, installTarget);
    const roles = roleNotice(policy, config.lanes);
    if (roles) console.error(`crewplane: warning: ${roles}`);
    return output({
      configured: true,
      started: false,
      agents: Object.keys(config.lanes),
    });
  }
  if (command === "setup") {
    const setupStyle = makeStyle(shouldColor(process.stderr, process.env));
    const report = await runSetup(rest, {
      requested,
      root,
      policy,
      env: process.env,
      tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      options,
      install: (value) =>
        installConfig(value, installTarget, { requireStopped: true }),
      stopped: () => stoppedProblem(directory),
      prior: () => loadPrior(directory),
      protectedPaths: [
        directory,
        controlDir,
        ctx.store,
        join(root, ".crewplane-state"),
        join(root, ".crewplane-local"),
      ],
      makeIO: () =>
        terminalIO(process.stdin, process.stderr, {
          style: setupStyle,
          // Typed menus: operator escape hatch, or stderr is not a terminal.
          plain:
            process.env.CREWPLANE_SETUP_PLAIN === "1" || !process.stderr.isTTY,
        }),
      style: setupStyle,
      // Before the closing text, so the next steps end the transcript.
      print: output,
      installDirectory: directory,
      standalone: standaloneBinary(),
    });
    for (const problem of report.problems)
      console.error(
        `crewplane: ${problem.code}${problem.lane ? ` (${problem.lane})` : ""}: ${problem.message}`,
      );
    // Interactive runs already showed every note in the transcript.
    if (report.mode === "non-interactive")
      for (const note of report.notes)
        console.error(`crewplane: note: ${note}`);
    if (report.problems.length) process.exitCode = 2;
    return report.mode === "interactive" ? undefined : output(report);
  }
  if (command === "doctor") {
    if (rest.length) throw new Error("doctor takes no options");
    const inspection = await inspectConfiguration({
      root,
      store: ctx.store,
      controlDir,
      instructionsPath: policy.instructionsPath,
    });
    const supervision = inspectSupervisorFiles({
      store: ctx.store,
      controlDir,
      identity,
      legacyLayout: inspection.legacyLayout,
    });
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
              message: `${boardProblem}: agents cannot use it either. Restore access to it; pause, cancel, stop and status work without it`,
            },
          ]),
      ...(recordProblem === null
        ? []
        : [{ code: "BOARD_INVALID" as const, message: recordProblem }]),
      ...(leftRunning === null
        ? []
        : [{ code: "AGENTS_UNSUPERVISED" as const, message: leftRunning }]),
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
  if (command === "status") {
    if (rest.length) throw new Error("status takes no options");
    // One damaged file must not hide the rest, least of all a live agent.
    const read = async (name: string) => {
      try {
        return await optional(join(directory, name));
      } catch (error) {
        console.error(
          `crewplane: ${error instanceof Error ? error.message : "unreadable state"}`,
        );
        process.exitCode = 1;
        return null;
      }
    };
    const desired = (await read("desired.json")) as {
      desiredRunning?: boolean;
    } | null;
    const state = (await read("state.json")) as State | null;
    const config = (await read("config.json")) as Config | null;
    const unsupervisedRuns = unsupervisedRunsIn(directory);
    const leftRunning = unsupervisedNotice(unsupervisedRuns);
    if (leftRunning) console.error(`crewplane: ${leftRunning}`);
    const pending: Array<{
      id: string;
      action: string;
      at: string | null;
      ageMs: number | null;
    }> = [];
    try {
      for (const file of await readdir(join(directory, "commands"))) {
        if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
        const id = file.slice(0, -5);
        try {
          const raw = JSON.parse(
            await readFile(join(directory, "commands", file), "utf8"),
          ) as { action?: unknown; at?: unknown };
          const at =
            typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at))
              ? raw.at
              : null;
          pending.push({
            id,
            action: typeof raw.action === "string" ? raw.action : "invalid",
            at,
            ageMs: at ? Date.now() - Date.parse(at) : null,
          });
        } catch {
          pending.push({ id, action: "invalid", at: null, ageMs: null });
        }
      }
    } catch {
      /* no commands directory yet */
    }
    pending.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
    // A killed supervisor leaves `running: true` behind, so check its PID.
    const alive = state?.running === true && isProcessAlive(state.pid);
    let view: unknown = null;
    // Controls queued before the first start must be visible too.
    if (!state && pending.length)
      view = {
        supervisor: {
          intent: null,
          observed: "not-started",
          heartbeatAgeMs: null,
          held: false,
        },
        lanes: {},
        pendingControls: pending,
        recentControls: [],
      };
    if (state) {
      const lanes = Object.fromEntries(
        Object.keys(config?.lanes ?? {}).map((id) => {
          const records = Object.values(state.records ?? {}).filter(
            (record) => record.lane === id,
          );
          return [
            id,
            {
              intent: {
                held:
                  state.instanceHeld === true ||
                  (state.held ?? []).includes(id),
                rev: state.laneRev?.[id] ?? 0,
              },
              observed: records.map((record) => ({
                run: record.runId ?? null,
                task: record.task,
                phase: record.status,
                cancelRequested: record.cancelRequested === true,
              })),
              pauses: records
                .filter((record) => record.status === "paused")
                .map((record) => ({
                  kind: record.pauseKind ?? "failure",
                  reason: record.reason,
                  pauseId: record.pauseId ?? null,
                })),
            },
          ];
        }),
      );
      const heartbeat = Date.parse(state.checkedAt ?? "");
      view = {
        supervisor: {
          intent: desired?.desiredRunning === false ? "stopped" : "running",
          observed: alive
            ? Number.isFinite(heartbeat) && Date.now() - heartbeat > 60000
              ? "stale"
              : "running"
            : "dead",
          heartbeatAgeMs: Number.isFinite(heartbeat)
            ? Date.now() - heartbeat
            : null,
          held: state.instanceHeld === true,
        },
        lanes,
        pendingControls: pending,
        recentControls: (state.controlLog ?? []).slice(-10),
      };
    }
    let unverifiedLegacy: unknown;
    if (unverifiedLegacyDirectory)
      unverifiedLegacy = {
        unverified: true,
        note: "agent-writable legacy state; not used by this release",
        // Bounded, non-blocking: a FIFO or huge file is "unreadable".
        state:
          readBoundedJson(join(unverifiedLegacyDirectory, "state.json")) ??
          "unreadable",
      };
    return output({
      desired,
      state,
      view,
      ...(unsupervisedRuns.length ? { unsupervisedRuns } : {}),
      ...(unverifiedLegacy === undefined ? {} : { unverifiedLegacy }),
    });
  }
  if (controlVerbs.includes(command)) {
    const opts = controlOptionsFor(command, rest);
    // Files of an agent-writable legacy directory are only read bounded and
    // non-blocking; failure is "absent".
    const readIn = async (path: string): Promise<unknown> =>
      directory === controlDir && path.startsWith(`${controlDir}/`)
        ? await optional(path)
        : readBoundedJson(path);
    // Halting never depends on a readable state; widening does.
    const state = (await readIn(join(directory, "state.json")).catch(
      (error) => {
        if (!isNarrowingAction(command)) throw error;
        console.error(`crewplane: ${(error as Error).message}`);
        return null;
      },
    )) as {
      generation?: string;
      laneRev?: Record<string, number>;
      held?: string[];
      records?: Record<
        string,
        {
          lane: string;
          task: string | null;
          sessionId?: string;
          runId?: string;
        }
      >;
      controlLog?: Array<{ id: string; outcome: string; code: string }>;
      running?: boolean;
      pid?: number;
      supervisorVersion?: string;
    } | null;
    // A queued verb is interpreted by the release that owns the live supervisor,
    // so a mismatched binary has to say when its own vocabulary may not apply.
    if (
      bypassedPin &&
      state?.running &&
      state.supervisorVersion !== pkg.version
    )
      console.error(
        state.supervisorVersion
          ? `crewplane: supervisor ${state.supervisorVersion} interprets queued commands; it may ignore ${command}. Queue it with that release's binary instead`
          : `crewplane: the running supervisor's release is unknown; it may ignore ${command}. Queue it with the pinned release's binary instead`,
      );
    const lane = opts["--lane"];
    const task = opts["--task"];
    const widening = ["retry", "resolve", "resume"].includes(command);
    if (
      opts["--expect-rev"] !== undefined &&
      !(
        /^\d+$/.test(opts["--expect-rev"]) &&
        Number.isSafeInteger(Number(opts["--expect-rev"]))
      )
    )
      throw new Error("--expect-rev must be a non-negative integer");
    const expectedRev =
      opts["--expect-rev"] !== undefined
        ? Number(opts["--expect-rev"])
        : widening && lane && state
          ? (state.laneRev?.[lane] ?? 0)
          : undefined;
    const targetRecords =
      state && lane && task
        ? Object.values(state.records ?? {}).filter(
            (record) => record.lane === lane && record.task === task,
          )
        : [];
    const targetRecord =
      targetRecords.length === 1 ? targetRecords[0] : undefined;
    const value = control({
      action: command,
      ...(opts["--confirm-cleanup"] === "true" ? { confirmCleanup: true } : {}),
      generation: state?.generation,
      ...(lane ? { lane } : {}),
      ...(task ? { task } : {}),
      ...(opts["--new-session"] === "true" ? { newSession: true } : {}),
      ...(opts["--text"] ? { text: opts["--text"] } : {}),
      ...(opts["--approve"] === "true"
        ? { resolution: "approve" as const }
        : {}),
      ...(opts["--deny"] === "true" ? { resolution: "deny" as const } : {}),
      ...(opts["--pause"] ? { pauseId: opts["--pause"] } : {}),
      ...(opts["--all"] === "true" ? { all: true } : {}),
      ...(opts["--run"] ? { run: opts["--run"] } : {}),
      ...(opts["--cancel-active"] === "true" ? { cancelActive: true } : {}),
      ...(expectedRev !== undefined ? { expectRev: expectedRev } : {}),
      ...(opts["--expect-run"]
        ? { expectRun: opts["--expect-run"] }
        : command === "retry" &&
            opts["--confirm-cleanup"] === "true" &&
            targetRecord?.runId
          ? { expectRun: targetRecord.runId }
          : {}),
      ...(opts["--expect-session"]
        ? { expectSession: opts["--expect-session"] }
        : command === "retry" &&
            opts["--new-session"] === "true" &&
            targetRecord?.sessionId
          ? { expectSession: targetRecord.sessionId }
          : {}),
      issuer: "cli",
      at: new Date().toISOString(),
    });
    const undecided =
      command === "resolve" &&
      (opts["--approve"] === undefined) === (opts["--deny"] === undefined);
    if (value.action === "invalid" || undecided)
      throw new Error(controlProblem(command, opts));
    if (opts["--wait"] !== undefined) {
      const seconds = Number(opts["--wait"]);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60)
        throw new Error("Wait must be an integer from 1 to 60 seconds");
    }
    if (value.lane) {
      if (isNarrowingAction(command)) {
        // Narrowing must never be blocked by a missing or foreign config: the
        // check applies only to the private config, and only when it exists.
        const known = (
          (await readIn(join(directory, "config.json")).catch(() => null)) as {
            lanes?: Record<string, unknown>;
          } | null
        )?.lanes;
        if (known && !(value.lane in known)) {
          if (directory === controlDir)
            throw unknownAgent(value.lane, Object.keys(known));
          console.error(
            "crewplane: that agent is not in the (unverified) legacy configuration; queueing anyway",
          );
        }
      } else {
        const { lanes } = await readConfig(directory);
        if (!(value.lane in lanes))
          throw unknownAgent(value.lane, Object.keys(lanes));
      }
    }
    if (directory === controlDir) {
      await ensureControlDirectory(directory);
      await bindControl(ctx.store, directory, identity, {
        narrowing: isNarrowingAction(command),
      });
    }
    const id = randomUUID();
    const endsRuns =
      command === "cancel" || (command === "stop" && value.cancelActive);
    if (endsRuns && directory === controlDir) {
      const result = await endUnsupervisedRuns({
        control: controlDir,
        matches: (run) =>
          command === "stop" ||
          value.all === true ||
          (run.lane === value.lane && run.runId === value.run),
        id,
        value,
      });
      if (result) {
        const left = unsupervisedNotice([
          ...result.remaining,
          ...result.unproven,
        ]);
        if (left) {
          console.error(`crewplane: ${left}`);
          process.exitCode = 2;
        }
        return output({
          id,
          ...endedOutcome(result),
          ...result,
          activation: false,
        });
      }
    }
    // Narrowing verbs are safe to apply late, so ambiguous legacy liveness
    // queues them in every candidate directory (shared with the dashboard).
    const { running: anyRunning } = await queueControl({
      id,
      value,
      controlDir,
      target: { directory, also },
      knownRunning: state?.running === true && isProcessAlive(state.pid),
      warn: (message) => console.error(message),
    });
    // A fresh heartbeat left by a killed supervisor is not a running one.
    const killed =
      state?.running === true && !isProcessAlive(state.pid) && !also.length;
    const unsupervised = !anyRunning || killed;
    // A pause still applies at the next start; every other verb goes stale.
    const willBeStale = unsupervised && command !== "pause";
    if (unsupervised)
      console.error(
        willBeStale
          ? `crewplane: no supervisor is running; this ${command} is bound to the current generation and will be refused as stale by the next start. ${
              isNarrowingAction(command)
                ? "No supervisor needs it"
                : `Run crewplane start, then run ${command} again`
            }`
          : "crewplane: no supervisor is running; the pause applies when a supervisor starts",
      );
    const leftRunning = unsupervisedNotice(unsupervisedRunsIn(controlDir));
    if (leftRunning) console.error(`crewplane: ${leftRunning}`);
    // `resume --all` lifts the instance hold only; say which agents stay held.
    const releasing = command === "resume" && value.all === true;
    const noteHeld = (held: string[] | undefined) => {
      if (!releasing || !held?.length) return;
      console.error(
        `crewplane: still held individually: ${held.map(printablePath).join(", ")}. Release each with crewplane resume --lane ID`,
      );
    };
    if (opts["--wait"] !== undefined && willBeStale) {
      noteHeld(state?.held);
      process.exitCode = 3;
      return output({ id, outcome: "queued", activation: false });
    }
    if (opts["--wait"] !== undefined) {
      const seconds = Number(opts["--wait"]);
      const deadline = Date.now() + seconds * 1000;
      while (Date.now() < deadline) {
        const current = (await readIn(join(directory, "state.json"))) as {
          held?: string[];
          controlLog?: Array<{ id: string; outcome: string; code: string }>;
        } | null;
        const entry = current?.controlLog?.find((item) => item.id === id);
        if (entry) {
          noteHeld(current?.held);
          process.exitCode =
            entry.outcome === "applied" || entry.outcome === "noop"
              ? 0
              : entry.outcome === "refused" || entry.outcome === "invalid"
                ? 2
                : 3;
          return output({
            id,
            outcome: entry.outcome,
            code: entry.code,
            activation: false,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      noteHeld(state?.held);
      process.exitCode = 124;
      return output({ id, outcome: "queued", activation: false });
    }
    noteHeld(state?.held);
    return output({ queued: command, id, activation: false });
  }
  if (command === "recover") {
    const ignorePids: number[] = [];
    let confirmed = false;
    for (let i = 0; i < rest.length; i += 2) {
      const next = rest[i + 1] ?? "";
      if (rest[i] === "--confirm" && next === "true" && !confirmed)
        confirmed = true;
      else if (
        rest[i] === "--ignore-pid" &&
        /^[1-9]\d{0,9}$/.test(next) &&
        Number(next) > 1
      )
        ignorePids.push(Number(next));
      else
        throw new Error(
          `Invalid command options: use --confirm true or --ignore-pid PID\n${commandHelp("recover")}`,
        );
    }
    return output(
      await recoverControl({ control: controlDir, confirmed, ignorePids }),
    );
  }
  if (command === "evidence") {
    const [action, ...args] = rest;
    const opts = options(args, ["--input", "--file", "--run", "--task"]);
    const applicable: Record<string, string[]> = {
      list: ["--task"],
      create: ["--input"],
      append: ["--run", "--input", "--file"],
      manifest: ["--run"],
    };
    for (const key of Object.keys(opts))
      if (applicable[action ?? ""]?.includes(key) === false)
        throw new Error(`${key} does not apply to evidence ${action}`);
    if (opts["--run"] && !/^qa_[a-f0-9]{32}$/.test(opts["--run"]))
      throw new Error(
        "--run needs a run ID (qa_...) as shown by crewplane evidence list",
      );
    const store = await createEvidenceStore(join(ctx.store, "evidence"));
    const metadata = async () => {
      if (!opts["--input"])
        throw new Error("Evidence mutation requires --input metadata.json");
      const text = await readInput(resolve(requested, opts["--input"]));
      try {
        return JSON.parse(text);
      } catch {
        throw new Error("Evidence metadata is not valid JSON");
      }
    };
    if (action === "list")
      return output(
        await store.list(opts["--task"] ? { task: opts["--task"] } : {}),
      );
    if (action === "create")
      return output(
        await store.createRun((await metadata()) as EvidenceRunInput),
      );
    if (action === "manifest" && opts["--run"])
      return output(await store.manifest(opts["--run"]));
    if (action === "append" && opts["--run"] && opts["--file"]) {
      const path = resolve(requested, opts["--file"]);
      const stat = await import("node:fs/promises")
        .then((fs) => fs.stat(path))
        .catch((error: NodeJS.ErrnoException) => {
          throw error.code === "ENOENT"
            ? new Error(`file not found: ${printablePath(path)}`)
            : error;
        });
      if (stat.size > 16 * 1024 * 1024)
        throw new Error("Evidence file exceeds artifact limit");
      return output(
        await store.append(
          opts["--run"],
          (await metadata()) as EvidenceCaptureInput,
          await readFile(path),
        ),
      );
    }
    throw new Error(
      "Use evidence list|create|append|manifest with the options each takes; run crewplane evidence --help",
    );
  }
  if (command === "monitor") return monitorMain(rest, root);
  if (command === "watchdog") {
    if (rest.length !== 1)
      throw new Error("watchdog requires start, once or status");
    return watchdogMain(rest, { control: controlDir });
  }
  if (command === "dashboard") {
    // Bare `--controls` is unambiguous, so it means true.
    const bare = rest.findIndex(
      (arg, i) =>
        arg === "--controls" && (rest[i + 1] ?? "--").startsWith("--"),
    );
    if (bare >= 0) rest.splice(bare + 1, 0, "true");
    const opts = options(rest, ["--port", "--controls"]);
    if (!["true", "false"].includes(opts["--controls"] ?? "false"))
      throw new Error(
        `--controls takes true or false (got ${printablePath(String(opts["--controls"]))})`,
      );
    const rawPort = opts["--port"] ?? "4310";
    const port = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || port < 1024 || port > 65535)
      throw new Error("Invalid port");
    const controls =
      opts["--controls"] === "true" ? { token: randomUUID() } : undefined;
    const session = { token: newSessionToken() };
    const server = createDashboard(root, {
      session,
      ...(controls ? { controls } : {}),
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    output(
      `Crewplane dashboard: http://127.0.0.1:${port}/#token=${session.token}${
        controls
          ? `\nControls enabled: POST /api/control from an exact Origin with both headers (both are required):\n  x-crewplane-token: ${controls.token}\n  x-crewplane-session: ${session.token}\nControls URL (operator access; treat like a password): http://127.0.0.1:${port}/#token=${session.token}&controls=${controls.token}`
          : ""
      }`,
    );
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => server.close());
    return;
  }
  if (command === "start") {
    if (!standaloneBinary())
      throw new Error(
        "Build and use dist/crewplane start so agents can invoke the same executable",
      );
    if (rest.length) throw new Error("start takes no options");
    const stored = await readConfig(directory);
    if (stored.root !== root)
      throw new Error("Configuration belongs to another project");
    // Roles come from committed policy, exactly as `configure` derives them.
    const config = validateConfig(applyPolicyRoles(stored, policy));
    process.env.CREWPLANE_EXECUTABLE = process.execPath;
    const controller = new AbortController();
    // Stay handled until the drain finishes: a repeated signal must not fall
    // back to the default action and kill the supervisor mid-drain. A closed
    // terminal (SIGHUP) stops it too, or its agents would run on without
    // limits; under `nohup` it stays ignored. Afterwards every write to that
    // terminal fails: `console` drops those silently, stream writes would not.
    const stopSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
    if (!ignoresHangup()) stopSignals.push("SIGHUP");
    for (const signal of stopSignals)
      process.on(signal, () => {
        if (controller.signal.aborted) return;
        console.error(
          `crewplane: ${signal} received; draining and stopping (further signals are ignored)`,
        );
        controller.abort();
      });
    const excluded = await notAllowedTasks(root, directory);
    return serve(config, directory, controller.signal, {
      store: ctx.store,
      gitCommon: common,
      // stderr only: stdout stays machine-readable.
      onStarted: () => {
        const enabled = Object.entries(config.lanes)
          .filter(([, lane]) => lane.enabled)
          .map(([id]) => id);
        console.error(
          [
            `crewplane: supervisor running (PID ${process.pid})`,
            `  control directory: ${printablePath(directory)}`,
            `  enabled agents: ${enabled.join(", ") || "none"}`,
            `  allowed tasks: ${config.allowedTasks.join(", ") || "none"}`,
            ...(excluded.length
              ? [`  warning: ${notAllowedNotice(excluded)}`]
              : []),
            "  Ctrl+C or `crewplane stop` drains and stops; `crewplane status` and `crewplane dashboard` show progress",
          ].join("\n"),
        );
      },
    });
  }
  throw unknownCommand(command);
}
await main().catch((error: unknown) => {
  console.error(
    `crewplane: ${error instanceof Error ? error.message : "Command failed"}`,
  );
  if (error instanceof ProjectVersionError)
    console.error(versionPinHint(error, dispatchSkip));
  process.exitCode = 1;
});
