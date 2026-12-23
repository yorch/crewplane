import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { assertRoadmapFormat } from "./board.ts";
import {
  agentListCommand,
  agentsCommand,
  taskListCommand,
} from "./commands/board.ts";
import { configureCommand, setupCommand } from "./commands/configure.ts";
import { controlCommand } from "./commands/control.ts";
import { dashboardCommand } from "./commands/dashboard.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { evidenceCommand } from "./commands/evidence.ts";
import { initCommand } from "./commands/init.ts";
import { migrateCommand } from "./commands/migrate.ts";
import { dispatchToPin, pinCommand, versionPinHint } from "./commands/pin.ts";
import { recoverCommand } from "./commands/recover.ts";
import { agents, type Invocation, output } from "./commands/shared.ts";
import { startCommand } from "./commands/start.ts";
import { statusCommand } from "./commands/status.ts";
import { updateCommand } from "./commands/update.ts";
import {
  checkBinding,
  checkControlDirectory,
  controlDirectory,
} from "./control.ts";
import { isNarrowingAction } from "./engine/control-policy.ts";
import { monitorMain } from "./engine/watch.ts";
import { watchdogMain } from "./engine/watchdog/runner.ts";
import { commandHelp, help } from "./help.ts";
import { resolveControlTarget } from "./migrate.ts";
import {
  defaultPolicy,
  discoverProject,
  ProjectVersionError,
  policyError,
  printablePath,
  projectPolicy,
} from "./project.ts";
import {
  isReleaseBuild,
  liveSupervisorRegistrations,
  readUpdateCache,
  scheduleAutoUpdate,
  shouldScheduleUpdate,
  supervisorRunning,
  updateCachePath,
  updateTarget,
} from "./update.ts";

/**
 * One command inside a project and every gate it passes before it runs. The
 * defaults are the strict ones: a new command that declares nothing refuses an
 * unusable board or policy, a release mismatch, an older state layout, a
 * foreign control directory and headless agents.
 */
interface Command {
  run(invocation: Invocation): Promise<void>;
  /**
   * Usable by a supervised child, which may only observe and use the board;
   * whatever configures, starts, controls, migrates, pins or updates is not.
   */
  headless?: true;
  /** `NAME list` is the only form there is. */
  listOnly?: true;
  /** Reads or prepares the board, so an unknown roadmap format refuses it. */
  readsBoard?: true;
  /** Must work when the board cannot be read: agents may be running. */
  withoutBoard?: true;
  /** Only observes or halts, so an unusable policy must not block it. */
  withoutPolicy?: true;
  /** Reports an unusable policy or board, or a pin mismatch, in its own output. */
  reportsProblems?: true;
  /**
   * When the binary does not match the project pin. `queue`: runs anyway, for
   * every operator safety and authority verb (halting, cancelling, resolving a
   * decision); the running supervisor's release interprets it. Note every other
   * project command stays blocked. `repin`: exists to resolve the mismatch.
   */
  pinMismatch?: "refuse" | "queue" | "repin";
  /**
   * How far the control directory is checked. `bound` (default): it must be
   * the one this store is bound to. `layout`: only private and not shadowed by
   * an older in-store layout. `unchecked`: never touches supervisor state, or
   * reports or repairs the layout itself. `unused`: not even located, so a bad
   * CREWPLANE_STATE_DIR cannot break it.
   */
  control?: "bound" | "layout" | "unchecked" | "unused";
  /**
   * May run although the store is bound to another control directory: always,
   * or once the board turned out to be unusable. Never for a verb that would
   * queue into a directory no supervisor reads and so only pretend to halt.
   */
  foreignBinding?: "warn" | "warn-without-board";
  /** Observes or halts supervision: warns of a supervisor bound elsewhere. */
  halting?: true;
  /** A dry run must not prepare the store or schedule an update. */
  dryRun?: (rest: string[]) => boolean;
  /** Fails when Git's exclude file cannot be written; others carry on. */
  mustExcludeState?: true;
  /** Never starts the background update check. */
  noAutoUpdate?: true;
}
const observe = { withoutBoard: true, withoutPolicy: true } as const;
const halt = { ...observe, pinMismatch: "queue", halting: true } as const;

/** Every project command. The order decides which near miss is suggested. */
const commands = new Map<string, Command>([
  [
    "init",
    {
      run: initCommand,
      readsBoard: true,
      control: "unused",
      mustExcludeState: true,
    },
  ],
  [
    "doctor",
    {
      run: doctorCommand,
      ...observe,
      headless: true,
      reportsProblems: true,
      control: "unchecked",
    },
  ],
  ["configure", { run: configureCommand, readsBoard: true }],
  ["setup", { run: setupCommand, readsBoard: true }],
  [
    "agents",
    { run: agentsCommand, readsBoard: true, headless: true, control: "layout" },
  ],
  [
    "task",
    {
      run: taskListCommand,
      readsBoard: true,
      headless: true,
      listOnly: true,
      control: "layout",
    },
  ],
  [
    "agent",
    { run: agentListCommand, readsBoard: true, headless: true, listOnly: true },
  ],
  ["start", { run: startCommand, readsBoard: true }],
  [
    "status",
    {
      run: statusCommand,
      ...observe,
      headless: true,
      halting: true,
      foreignBinding: "warn",
    },
  ],
  ["pause", { run: controlCommand, ...halt }],
  ["resume", { run: controlCommand, pinMismatch: "queue" }],
  ["retry", { run: controlCommand }],
  ["nudge", { run: controlCommand }],
  ["stop", { run: controlCommand, ...halt }],
  ["rollout", { run: controlCommand }],
  ["resolve", { run: controlCommand, pinMismatch: "queue" }],
  ["cancel", { run: controlCommand, ...halt }],
  [
    "dashboard",
    {
      run: dashboardCommand,
      readsBoard: true,
      withoutBoard: true,
      foreignBinding: "warn-without-board",
    },
  ],
  ["evidence", { run: evidenceCommand, headless: true, control: "layout" }],
  [
    "monitor",
    {
      run: ({ rest, root }) => monitorMain(rest, root),
      readsBoard: true,
      headless: true,
      control: "layout",
    },
  ],
  [
    "watchdog",
    {
      run: async ({ controlDir, rest }) => {
        if (rest.length !== 1)
          throw new Error("watchdog requires start, once or status");
        await watchdogMain(rest, { control: controlDir });
      },
    },
  ],
  [
    "migrate",
    {
      run: migrateCommand,
      control: "unchecked",
      dryRun: (rest) => rest.includes("--dry-run"),
    },
  ],
  [
    "recover",
    {
      run: recoverCommand,
      withoutBoard: true,
      foreignBinding: "warn-without-board",
    },
  ],
  [
    "pin",
    {
      run: pinCommand,
      pinMismatch: "repin",
      control: "unchecked",
      noAutoUpdate: true,
    },
  ],
]);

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
  const near = [...commands.keys(), "update"].find(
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
/**
 * Best-effort background check. It never delays or fails a foreground command
 * and never replaces the executable while long-lived work or any live
 * supervisor is present.
 */
async function autoUpdate(command: string) {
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
/** Why the last pin mismatch could not hand off, for the refusal to explain. */
let dispatchSkip: string | undefined;

type Project = Pick<
  Invocation,
  | "store"
  | "gitCommon"
  | "root"
  | "policy"
  | "bypassedPin"
  | "policyProblem"
  | "boardProblem"
>;
/**
 * Find the project, prepare its board and load its policy, each as strictly as
 * `gates` asks. A project pinned to another release may be handed to it here.
 */
async function openProject(
  command: string,
  gates: Command,
  requested: string,
  dryRun: boolean,
): Promise<Project> {
  const place = (found: {
    store: string;
    common: string;
    primary: string;
  }) => ({
    store: found.store,
    gitCommon: found.common,
    root: found.primary,
  });
  let at: ReturnType<typeof place>;
  let boardProblem: string | null = null;
  try {
    if (dryRun) at = place(discoverProject(requested));
    else
      try {
        const ready = (await agents(["init"], requested)) as {
          store: string;
          gitCommonDir: string;
          projectRoot: string;
        };
        at = {
          store: ready.store,
          gitCommon: ready.gitCommonDir,
          root: ready.projectRoot,
        };
      } catch (error) {
        if (!gates.withoutBoard) throw error;
        const found = discoverProject(requested, { lenientStore: true });
        // A pin mismatch or an unusable policy is handled below, as ever.
        projectPolicy(found.primary);
        const { code } = error as NodeJS.ErrnoException;
        if (error instanceof ProjectVersionError || !code) throw error;
        at = place(found);
        boardProblem = `the project board ${printablePath(found.store)} cannot be used (${code === "RECORD_UNREADABLE" ? (error as Error).message : code})`;
        if (!gates.reportsProblems)
          console.error(
            `crewplane: ${boardProblem}; running ${command} without it. Run crewplane doctor`,
          );
      }
    const policy = projectPolicy(at.root);
    if (gates.readsBoard) assertRoadmapFormat(policy.roadmapFormat);
    return {
      ...at,
      policy,
      bypassedPin: false,
      policyProblem: null,
      boardProblem,
    };
  } catch (error) {
    const pinned = error instanceof ProjectVersionError;
    const pinMismatch = gates.pinMismatch ?? "refuse";
    if (pinned)
      dispatchSkip =
        pinMismatch === "repin"
          ? undefined
          : await dispatchToPin(error, requested);
    const found = discoverProject(requested, {
      lenientStore: gates.withoutBoard === true,
    });
    const policyProblem = policyError(found.primary);
    // Neither an edited policy nor a replaced binary may lock the operator out
    // of halting live work; `pin` exists to resolve a mismatch. Widening verbs
    // stay closed. Under a pin, doctor keeps reporting the pin.
    if (
      policyProblem === null
        ? !(pinned && pinMismatch !== "refuse")
        : !gates.withoutPolicy || (pinned && gates.reportsProblems)
    )
      throw error;
    if (policyProblem === null) {
      const policy = projectPolicy(found.primary, { checkVersion: false });
      if (pinMismatch === "queue")
        console.error(
          `crewplane: queuing ${command} despite the release mismatch; every other project command stays blocked`,
        );
      return {
        ...place(found),
        policy,
        bypassedPin: true,
        policyProblem,
        boardProblem,
      };
    }
    if (!gates.reportsProblems)
      console.error(
        `crewplane: ${policyProblem}; running ${command} anyway because it only observes or halts. Run crewplane doctor`,
      );
    return {
      ...place(found),
      policy: defaultPolicy,
      bypassedPin: false,
      policyProblem,
      boardProblem,
    };
  }
}

type ControlTarget = Pick<
  Invocation,
  "directory" | "also" | "unverifiedLegacyDirectory"
>;
/** Decide which control directory a command acts on, and refuse a wrong one. */
async function resolveControl(
  command: string,
  gates: Command,
  project: Project,
  controlDir: string,
): Promise<ControlTarget> {
  const { store, root, gitCommon, boardProblem } = project;
  const check = gates.control ?? "bound";
  if (check === "unused" || check === "unchecked")
    return {
      directory: controlDir,
      also: [],
      unverifiedLegacyDirectory: undefined,
    };
  // Fails closed while an older in-store layout exists (halting verbs excepted).
  const target = resolveControlTarget(store, controlDir, command);
  if (target.warning) console.error(target.warning);
  if (target.directory === controlDir) {
    checkControlDirectory(controlDir);
    if (gates.halting)
      for (const live of await liveSupervisorRegistrations())
        if (
          live.store === store &&
          live.control !== undefined &&
          live.control !== controlDir
        )
          console.error(
            `crewplane: a live supervisor (PID ${live.pid}) uses control directory ${printablePath(live.control)}, not ${printablePath(controlDir)}; rerun with the environment it was started with (CREWPLANE_STATE_DIR, XDG_STATE_HOME, HOME)`,
          );
    if (check === "bound")
      try {
        checkBinding(
          store,
          controlDir,
          { primaryRoot: root, gitCommon },
          { narrowing: isNarrowingAction(command) },
        );
      } catch (error) {
        const tolerated =
          gates.foreignBinding === "warn" ||
          (gates.foreignBinding === "warn-without-board" &&
            boardProblem !== null);
        if (!tolerated) throw error;
        console.error(
          `crewplane: ${error instanceof Error ? error.message : "control binding mismatch"}`,
        );
      }
  }
  return {
    directory: target.directory,
    also: target.also ?? [],
    unverifiedLegacyDirectory: target.unverifiedLegacy,
  };
}

/** Pass a command through its declared gates, in this order, and run it. */
async function runInProject(
  command: string,
  gates: Command,
  rest: string[],
  requested: string,
) {
  const dryRun = gates.dryRun?.(rest) ?? false;
  const project = await openProject(command, gates, requested, dryRun);
  const { root, gitCommon, policy, bypassedPin, policyProblem, boardProblem } =
    project;
  // Only a prepared store (no fallback above) is known to exist.
  if (
    !dryRun &&
    !bypassedPin &&
    policyProblem === null &&
    boardProblem === null
  )
    // A read-only .git must not break the command; `init` reports it.
    await excludeRuntimeState(gitCommon).catch((error) => {
      if (gates.mustExcludeState) throw error;
    });
  // Control plane: private per-user directory, never inside the project store.
  const controlDir = gates.control === "unused" ? "" : controlDirectory(root);
  const target = await resolveControl(command, gates, project, controlDir);
  if (
    !gates.noAutoUpdate &&
    !policy.requiredVersion &&
    !dryRun &&
    policyProblem === null
  )
    await autoUpdate(command).catch(() => {});
  await gates.run({
    command,
    rest,
    requested,
    ...project,
    identity: { primaryRoot: root, gitCommon },
    controlDir,
    ...target,
  });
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
  const gates = commands.get(command);
  if (!gates && command !== "update") throw unknownCommand(command);
  const wellFormed =
    !gates?.listOnly || (rest.length === 1 && rest[0] === "list");
  if (process.env.CREWPLANE_HEADLESS_LANE && !(gates?.headless && wellFormed))
    throw new Error("This command is unavailable to headless agents");
  if (!wellFormed) throw new Error(`Use crewplane ${command} list`);
  // Works outside a project, so no project gate applies.
  if (!gates) return updateCommand(rest);
  return runInProject(command, gates, rest, requested);
}
await main().catch((error: unknown) => {
  console.error(
    `crewplane: ${error instanceof Error ? error.message : "Command failed"}`,
  );
  if (error instanceof ProjectVersionError)
    console.error(versionPinHint(error, dispatchSkip));
  process.exitCode = 1;
});
