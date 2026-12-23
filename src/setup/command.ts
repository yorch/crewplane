import { randomBytes } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { SafetyCheck } from "../binary-safety.ts";
import type { Config } from "../contracts.ts";
import {
  type DoctorProblem,
  effectiveBinary,
  inspectBinary,
} from "../doctor.ts";
import { type Harness, instructionFileProblem } from "../engine/harness.ts";
import {
  assignCommand,
  coordinatorOf,
  type ProjectPolicy,
  printablePath,
  validId,
  validTaskId,
} from "../project.ts";
import { cardFinished, cardOwner } from "../task-card.ts";
import {
  acceptBinary,
  type Detection,
  describeRejection,
  detectHarnesses,
  type ExecutableCheck,
  harnessCommands,
  isUsableExecutable,
  type Rejection,
  safetyFor,
} from "./detect.ts";
import { noPrior, type Prior, planEpochs } from "./epochs.ts";
import { decodeConfig } from "./install.ts";
import { checkOut, prepareOut, type SweepOptions } from "./out.ts";
import {
  type CarriageReturn,
  CRLF_WINDOW_MS,
  createKeyParser,
  reduceSelect,
  renderSelect,
  rowsFor,
  type SelectOption,
  type SelectState,
} from "./select.ts";
import { plainStyle, type Style, wrap } from "./style.ts";
import {
  acceptModel,
  acceptPiModel,
  buildConfig,
  type ClaudeSettings,
  defaultClaudeSettings,
  defaultImplementerId,
  defaultLimits,
  harnessesUsed,
  isTemplate,
  type LimitName,
  laneHarnesses,
  parseCost,
  parseImplementers,
  parseLimit,
  parseMcp,
  parsePermissionMode,
  parseSettingSources,
  parseTaskIds,
  roleHarnesses,
  type SetupAnswers,
  SetupError,
  type SetupPolicy,
  type Template,
  templates,
} from "./templates.ts";
import {
  reviewSummary,
  runWizard,
  SetupAborted,
  type WizardIO,
} from "./wizard.ts";

export const setupOptions = [
  "--non-interactive",
  "--template",
  "--binary",
  "--claude-binary",
  "--opencode-binary",
  "--pi-binary",
  "--model",
  "--reviewer-model",
  "--reviewer-harness",
  "--pi-model",
  "--tasks",
  "--implementers",
  "--out",
  "--install",
  "--confirm-stopped",
  "--claude-permission-mode",
  "--claude-mcp",
  "--claude-setting-sources",
  "--max-cost-usd",
  "--max-parallel",
  "--interval-seconds",
  "--max-run-minutes",
  "--max-runs-per-hour",
];
const limitFlags: Record<string, LimitName> = {
  "--max-parallel": "maxParallel",
  "--interval-seconds": "intervalSeconds",
  "--max-run-minutes": "maxRunMinutes",
  "--max-runs-per-hour": "maxRunsPerHour",
};

export interface SetupReport {
  version: 1;
  mode: "interactive" | "non-interactive";
  template: Template | "custom";
  config: Record<string, unknown>;
  confirmedStopped: boolean;
  written: string | null;
  installed: boolean;
  problems: DoctorProblem[];
  notes: string[];
  next: string[];
}

export interface SetupDeps {
  /** Base for relative `--out` paths: `--project` when given, else the invocation directory. */
  requested: string;
  root: string;
  /** Prints the report of an interactive run, before the closing text. */
  print?: (report: SetupReport) => void;
  policy: ProjectPolicy;
  env: Record<string, string | undefined>;
  /** True only when both stdin and stdout are terminals. */
  tty: boolean;
  options: (args: string[], allowed: string[]) => Record<string, string>;
  /**
   * Shared with `configure`; receives the generated runtime JSON. Must itself
   * refuse while a supervisor runs or is live, inside the install lock.
   */
  install: (value: Record<string, unknown>) => Promise<Config>;
  /** Why a stop confirmation cannot be recorded now (running state or live supervisor), or null. */
  stopped?: () => Promise<string | null>;
  /** Read-only view of the installed configuration and supervisor records. */
  prior?: () => Promise<Prior>;
  /** Directories `--out` may never point into (control directory, stores). */
  protectedPaths?: string[];
  makeIO: () => WizardIO;
  /** Terminal styling for the interactive transcript (stderr); plain when absent. */
  style?: Style;
  /**
   * True inside the standalone compiled executable (cli.ts passes
   * `standaloneBinary()`). `crewplane start` refuses to run from source, so the
   * closing hint says so when this is false. Absent keeps the plain hint.
   */
  standalone?: boolean;
  /** Directory the configuration is installed into, named in the closing summary. */
  installDirectory?: string;
  /** Where one-line notes about side effects go; stderr by default (never stdout). */
  warn?: (message: string) => void;
  /** Stale temporary file sweep settings for `--out` (clock and age, for tests). */
  sweep?: SweepOptions;
  check?: ExecutableCheck;
  safety?: SafetyCheck;
  now?: () => Date;
  epoch?: () => string;
}

const bool = (opts: Record<string, string>, flag: string) => {
  const value = opts[flag];
  if (value === undefined) return false;
  if (value !== "true") throw new Error(`${flag} must be true`);
  return true;
};

const maxCardBytes = 8192;
const maxCards = 200;
/**
 * Cheap, bounded discovery of task IDs and card owners, only to seed wizard
 * defaults the operator must confirm. Cards that say they are finished are
 * ignored; every ID passes the same validation as an operator-typed one;
 * failures mean "none". Never used to authorize anything on its own.
 */
export async function discoverTasks(
  root: string,
  tasksPath: string,
  reserved: ReadonlySet<string>,
): Promise<{ tasks: string[]; implementers: string[] }> {
  const tasks: string[] = [];
  const owners = new Set<string>();
  try {
    const directory = join(root, tasksPath);
    const names = (await readdir(directory)).sort().slice(0, 500);
    for (const name of names) {
      if (tasks.length >= maxCards) break;
      const id = name.endsWith(".md") ? name.slice(0, -3) : "";
      if (!validTaskId(id)) continue;
      const path = join(directory, name);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile()) continue;
      const handle = await open(path, "r").catch(() => null);
      if (!handle) continue;
      try {
        const buffer = Buffer.alloc(maxCardBytes);
        const { bytesRead } = await handle.read(buffer, 0, maxCardBytes, 0);
        const text = buffer.toString("utf8", 0, bytesRead);
        if (cardFinished(text)) continue;
        tasks.push(id);
        const owner = cardOwner(text);
        if (owner && validId(owner) && !reserved.has(owner)) owners.add(owner);
      } finally {
        await handle.close();
      }
    }
  } catch {
    // No task directory: nothing to suggest.
  }
  return { tasks, implementers: [...owners].sort() };
}

/**
 * Doctor-equivalent verification of a generated configuration using the same
 * primitives doctor uses (validateConfig without the binary check, then
 * inspectBinary per lane, which includes the binary safety check, and the
 * instruction-file check). Nothing is executed.
 */
export async function checkGenerated(
  config: Config,
  safety: SafetyCheck = safetyFor(isUsableExecutable),
): Promise<DoctorProblem[]> {
  const problems: DoctorProblem[] = [];
  const reported = new Set<string>();
  for (const [id, lane] of Object.entries(config.lanes)) {
    const harness = lane.harness ?? "codex";
    const { probe, code } = await inspectBinary(
      effectiveBinary(config, harness),
      harness,
      safety,
    );
    if (code && !(probe.path && reported.has(probe.path))) {
      problems.push({
        // Setup reports an unsafe binary as invalid, as it always has.
        code: code === "BINARY_UNSAFE" ? "BINARY_INVALID" : code,
        lane: id,
        message: probe.problem ?? "binary unusable",
      });
      if (probe.path) reported.add(probe.path);
    }
    if (lane.instructionsPath) {
      const problem = instructionFileProblem(
        config.root,
        lane.instructionsPath,
      );
      if (problem)
        problems.push({
          code: "INSTRUCTIONS_INVALID",
          lane: id,
          message: problem,
        });
    }
  }
  return problems;
}

const policyOf = (policy: ProjectPolicy): SetupPolicy => ({
  coordinator: policy.coordinator as string,
  reviewers: [...(policy.reviewers ?? [])],
  reviewerRoles: { ...(policy.reviewerRoles ?? {}) },
});

/** Build the answers for a non-interactive run from flags and PATH detection. */
async function nonInteractiveAnswers(
  opts: Record<string, string>,
  deps: SetupDeps,
  detection: Detection,
  rejected: Rejection[],
  confirmed: boolean,
): Promise<{ answers: SetupAnswers; template: Template }> {
  const check = deps.check ?? isUsableExecutable;
  const safety = deps.safety ?? safetyFor(check);
  const template = opts["--template"];
  if (!isTemplate(template))
    throw new Error(`setup requires --template ${templates.join("|")}`);
  const reviewerHarness = opts["--reviewer-harness"] ?? "opencode";
  if (opts["--reviewer-harness"] !== undefined && template !== "mixed")
    throw new Error("--reviewer-harness applies only to the mixed template");
  if (reviewerHarness !== "opencode" && reviewerHarness !== "pi")
    throw new Error("--reviewer-harness must be opencode or pi");
  const roles = roleHarnesses(template, reviewerHarness);
  const used = harnessesUsed(roles);

  const flagFor: Record<Harness, string> = {
    codex: "--binary",
    claude: "--claude-binary",
    opencode: "--opencode-binary",
    pi: "--pi-binary",
  };
  for (const harness of ["codex", "claude", "opencode", "pi"] as const)
    if (opts[flagFor[harness]] !== undefined && !used.includes(harness))
      throw new Error(
        `${flagFor[harness]} does not apply to the ${template} template`,
      );
  const binaries: SetupAnswers["binaries"] = {};
  for (const harness of used) {
    const given = opts[flagFor[harness]];
    const path = given ?? detection[harness];
    if (!path) {
      const refused = rejected
        .filter((r) => r.path.endsWith(`/${harnessCommands[harness]}`))
        .map(describeRejection);
      throw new Error(
        `No ${harness} executable found on PATH${refused.length ? ` (${refused.join("; ")})` : ""}; pass ${flagFor[harness]} ABSOLUTE_PATH`,
      );
    }
    binaries[harness] = await acceptBinary(path, harness, check, safety);
  }

  const models: SetupAnswers["models"] = {};
  let piModel: SetupAnswers["piModel"];
  const modelOwner: Harness =
    template === "mixed" ? "claude" : (used[0] as Harness);
  if (opts["--model"] !== undefined) {
    const model = acceptModel(modelOwner, opts["--model"]);
    if (model) models[modelOwner] = model;
  }
  if (opts["--reviewer-model"] !== undefined) {
    if (template !== "mixed" || reviewerHarness !== "opencode")
      throw new Error(
        "--reviewer-model applies only to the mixed template with opencode reviewers",
      );
    const reviewerModel = acceptModel("opencode", opts["--reviewer-model"]);
    if (reviewerModel) models.opencode = reviewerModel;
  }
  if (opts["--pi-model"] !== undefined) {
    if (!(template === "mixed" && reviewerHarness === "pi"))
      throw new Error("--pi-model applies only to mixed with pi reviewers");
    piModel = acceptPiModel(opts["--pi-model"]);
  }
  for (const harness of used)
    if (harness !== "codex" && harness !== "pi" && !models[harness])
      throw new Error(
        `${harness} requires a model: pass ${harness === modelOwner ? "--model ID" : "--reviewer-model ID"}`,
      );

  const claude: ClaudeSettings = { ...defaultClaudeSettings };
  const claudeFlags = [
    "--claude-permission-mode",
    "--claude-mcp",
    "--claude-setting-sources",
    "--max-cost-usd",
  ];
  if (
    !used.includes("claude") &&
    claudeFlags.some((f) => opts[f] !== undefined)
  )
    throw new Error(`Claude flags do not apply to the ${template} template`);
  if (opts["--claude-permission-mode"] !== undefined)
    claude.implementerMode = parsePermissionMode(
      opts["--claude-permission-mode"],
    );
  if (opts["--claude-mcp"] !== undefined)
    claude.mcp = parseMcp(opts["--claude-mcp"]);
  if (opts["--claude-setting-sources"] !== undefined)
    claude.settingSources = parseSettingSources(
      opts["--claude-setting-sources"],
    );
  if (opts["--max-cost-usd"] !== undefined)
    claude.maxCostUsdPerRun = parseCost(opts["--max-cost-usd"]);

  // Authorization is never inferred from files on disk: the operator names
  // every task that may run and every implementer lane.
  if (opts["--tasks"] === undefined)
    throw new Error(
      "setup --non-interactive requires --tasks ID,ID: only the tasks you name may ever run (task cards on disk are not trusted)",
    );
  const allowedTasks = parseTaskIds(opts["--tasks"]);
  const implementers =
    opts["--implementers"] !== undefined
      ? parseImplementers(opts["--implementers"])
      : [defaultImplementerId];
  const limits = defaultLimits();
  for (const [flag, name] of Object.entries(limitFlags))
    if (opts[flag] !== undefined) limits[name] = parseLimit(name, opts[flag]);
  return {
    template,
    answers: {
      roles,
      binaries,
      models,
      ...(piModel ? { piModel } : {}),
      claude,
      allowedTasks,
      implementers,
      limits,
      ...(confirmed
        ? {
            confirmedStoppedAt: (
              deps.now ?? (() => new Date())
            )().toISOString(),
          }
        : {}),
      ...(roles.reviewer === "pi"
        ? { sessionEpoch: (deps.epoch ?? defaultEpoch)() }
        : {}),
    },
  };
}
const defaultEpoch = () => `setup-${randomBytes(6).toString("hex")}`;

const shellQuote = (value: string) =>
  /^[A-Za-z0-9_/.,:=@%+-]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, `'\\''`)}'`;

export async function runSetup(
  args: string[],
  deps: SetupDeps,
): Promise<SetupReport> {
  const opts = deps.options(args, setupOptions);
  const nonInteractive = bool(opts, "--non-interactive");
  if (!nonInteractive) {
    if (Object.keys(opts).length)
      throw new Error(
        "setup options other than --non-interactive true require non-interactive mode",
      );
    if (!deps.tty)
      throw new Error(
        "setup needs an interactive terminal on stdin and stdout; use `setup --non-interactive true --template NAME --tasks ID,ID` in scripts",
      );
  }
  const setup = policyOf(deps.policy);
  const reserved = new Set([setup.coordinator, ...setup.reviewers]);
  const check = deps.check ?? isUsableExecutable;
  const safety = deps.safety ?? safetyFor(check);
  const now = deps.now ?? (() => new Date());
  const epoch = deps.epoch ?? defaultEpoch;
  const protectedPaths = deps.protectedPaths ?? [];
  const outPathOf = (out: string) => resolve(deps.requested, out);
  const refuseRunning = async (what: string) => {
    const problem = await deps.stopped?.();
    if (problem)
      throw new Error(
        `Refusing ${what}: ${problem}. Stop the supervisor and inspect it first`,
      );
  };
  const rejected: Rejection[] = [];
  const detection = await detectHarnesses(
    deps.env.PATH,
    check,
    safety,
    rejected,
  );
  const prior = deps.prior ? await deps.prior() : noPrior;
  const notes: string[] = rejected.map(describeRejection);
  if (prior.configUnreadable)
    notes.push(
      "the installed configuration cannot be read; installing sets that file aside in the control directory as config.json.unreadable-<time>. Its limits, allowed tasks and agents are not carried over: check the new ones",
    );

  let answers: SetupAnswers;
  let template: Template | "custom";
  let install = false;
  let out: string | undefined;
  let io: WizardIO | undefined;
  let discoveredTasks: string[] = [];
  /** Notes the interactive transcript has already displayed. */
  const shown = new Set<string>();
  if (nonInteractive) {
    const confirmed = bool(opts, "--confirm-stopped");
    install = bool(opts, "--install");
    out = opts["--out"];
    if (install && !confirmed)
      throw new Error(
        "--install requires --confirm-stopped true after you have verified the supervisor is stopped",
      );
    // Refusals first: nothing below may run, let alone write, past one.
    if (confirmed) await refuseRunning("--confirm-stopped true");
    if (out !== undefined) await checkOut(outPathOf(out), protectedPaths);
    ({ answers, template } = await nonInteractiveAnswers(
      opts,
      deps,
      detection,
      rejected,
      confirmed,
    ));
    const plan = planEpochs(laneHarnesses(answers, setup), prior, epoch);
    if (Object.keys(plan.epochs).length) answers.laneEpochs = plan.epochs;
    notes.push(...plan.notes);
  } else {
    const discovered = await discoverTasks(
      deps.root,
      deps.policy.tasksPath,
      reserved,
    );
    io = deps.makeIO();
    const style = deps.style ?? plainStyle;
    for (const note of notes) shown.add(note);
    const result = await runWizard(io, {
      policy: setup,
      detection,
      rejected,
      prior,
      discoveredTasks: discovered.tasks,
      discoveredImplementers: discovered.implementers,
      check,
      safety,
      style,
      tasksPath: deps.policy.tasksPath,
      verifyStopped: async () => (await deps.stopped?.()) ?? null,
      checkOut: (path) => checkOut(outPathOf(path), protectedPaths),
      now,
      epoch,
      review: (a) => {
        const built = buildConfig(a, setup);
        for (const note of built.notes) shown.add(note);
        return reviewSummary(style, a, setup, built);
      },
    }).catch((error) => {
      io?.close?.();
      throw error;
    });
    answers = result.answers;
    template = result.template;
    install = result.install;
    out = result.out;
    discoveredTasks = discovered.tasks;
    // The wizard already showed the epoch notes (once, before the review
    // prompt); repeating them in the report would print them again.
  }

  try {
    const built = buildConfig(answers, setup);
    notes.push(...built.notes);
    // Validate exactly as `configure` will; the stop confirmation is only a
    // placeholder here so every other field is still checked when it is absent.
    const decoded = decodeConfig(
      {
        ...built.config,
        confirmedStoppedAt: answers.confirmedStoppedAt ?? now().toISOString(),
      },
      { root: deps.root, policy: deps.policy },
      // The binary is checked below by the same probe doctor uses, so a missing or
      // unusable one becomes a BINARY_* problem (exit 2), not a thrown error.
      { checkBinary: false },
    );
    const problems = await checkGenerated(decoded, safety);
    const text = `${JSON.stringify(built.config, null, 2)}\n`;
    const outPath = out === undefined ? null : outPathOf(out);
    let written: string | null = null;
    let installed = false;
    if (problems.length) {
      if (install || outPath)
        notes.push("nothing was written because verification found problems");
    } else {
      // Prepare the file first (all refusals, content fsynced under a temporary
      // name) but publish it only after the install succeeded: a refused install
      // must not leave behind a file that carries a stop confirmation.
      const plan = outPath
        ? await prepareOut(outPath, text, protectedPaths, {
            ...deps.sweep,
            onRemoved: (removed) =>
              (deps.warn ?? ((m) => console.error(m)))(
                `crewplane: removed stale temporary file ${printablePath(removed)}`,
              ),
          })
        : null;
      try {
        if (install) {
          await deps.install(built.config);
          installed = true;
        }
        if (plan) {
          try {
            await plan.commit();
          } catch (error) {
            throw new Error(
              `${installed ? "The configuration WAS installed, but " : ""}--out was not written: ${error instanceof Error ? error.message : "write failed"}`,
            );
          }
          written = plan.path;
        }
      } catch (error) {
        await plan?.discard();
        throw error;
      }
    }
    const next: string[] = [];
    if (installed) next.push("crewplane doctor");
    else {
      if (!answers.confirmedStoppedAt)
        next.push(
          "verify the supervisor is stopped, then record confirmedStoppedAt",
        );
      next.push(
        `crewplane configure --file ${written ? shellQuote(written) : "PATH"}`,
        "crewplane doctor",
      );
    }
    const report: SetupReport = {
      version: 1,
      mode: nonInteractive ? "non-interactive" : "interactive",
      template,
      config: built.config,
      confirmedStopped: answers.confirmedStoppedAt !== undefined,
      written,
      installed,
      problems,
      notes,
      next,
    };
    if (io) {
      deps.print?.(report);
      io.write(
        doneBlock(
          deps,
          report,
          answers,
          discoveredTasks,
          shown,
          deps.style ?? plainStyle,
        ),
      );
    }
    return report;
  } finally {
    io?.close?.();
  }
}

/** Closing summary for the interactive transcript (stderr only). */
function doneBlock(
  deps: SetupDeps,
  report: SetupReport,
  answers: SetupAnswers,
  discoveredTasks: string[],
  shown: ReadonlySet<string>,
  style: Style,
): string {
  const tasksPath = deps.policy.tasksPath;
  const instructionsPath = deps.policy.instructionsPath;
  let text = `\n${style.bold("Done")}\n${style.dim("----")}\n`;
  const lines: string[] = [];
  if (report.problems.length)
    lines.push(
      style.error(
        "Verification found problems (listed below); nothing was written.",
      ),
    );
  else if (report.installed)
    lines.push(
      `Installed the configuration${deps.installDirectory ? ` into ${printablePath(deps.installDirectory)}` : ""}.`,
    );
  if (report.written)
    lines.push(`Wrote the JSON to ${printablePath(report.written)}.`);
  if (!report.installed && !report.written && !report.problems.length)
    lines.push("Nothing was written.");
  text += wrap(lines.join(" "));
  const extra = report.notes.filter((n) => !shown.has(n));
  for (const note of extra) text += `  ${style.warn(`! ${note}`)}\n`;
  if (!report.problems.length) {
    const steps: string[] = [];
    const missing = answers.allowedTasks.filter(
      (id) => !discoveredTasks.includes(id),
    );
    if (missing.length)
      steps.push(
        `Write task cards for ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""} in ${tasksPath}/ (for example ${tasksPath}/${missing[0]}.md), each with a line \`Owner: ${answers.implementers[0]}.\``,
      );
    if (instructionFileProblem(deps.root, instructionsPath))
      steps.push(
        `Create ${instructionsPath}: the instructions every agent reads (see crewplane.json instructionsPath)`,
      );
    if (!report.installed) {
      const file = report.written ? shellQuote(report.written) : null;
      steps.push(
        file
          ? `${report.confirmedStopped ? "Install it" : "Stop every old harness and supervisor, add confirmedStoppedAt, then install"}: crewplane configure --file ${file}`
          : "Nothing is installed yet: rerun `crewplane setup` and answer yes to install, or give an --out path and use `crewplane configure --file PATH`",
      );
    }
    steps.push(
      `Commit crewplane.json and ${tasksPath}/`,
      `Assign each task to an agent, for example: \`${assignCommand(coordinatorOf(deps.policy), answers.allowedTasks[0] ?? "T1", answers.implementers[0] ?? defaultImplementerId)}\``,
      "Run `crewplane doctor` to check the setup",
      deps.standalone === false
        ? `Run start from the compiled executable: build it in your crewplane checkout (bun run build) and run \`<checkout>/dist/crewplane --project ${shellQuote(printablePath(deps.root))} start\`; start refuses to run from source`
        : "Run `crewplane start` to start the supervisor",
    );
    text += `\n${style.bold("Next steps")}\n`;
    steps.forEach((step, i) => {
      text += `  ${i + 1}. ${step}\n`;
    });
  }
  text += `\n${style.dim("The JSON report above is on stdout, for scripts.")}\n`;
  return text;
}

export interface SignalSource {
  pid: number;
  // biome-ignore lint/suspicious/noExplicitAny: matches NodeJS.Process listener typing
  on(event: string, listener: (...args: any[]) => void): unknown;
  // biome-ignore lint/suspicious/noExplicitAny: matches NodeJS.Process listener typing
  off(event: string, listener: (...args: any[]) => void): unknown;
  kill(pid: number, signal: string): unknown;
}

export interface TerminalOptions {
  style?: Style;
  /** Force typed menus even on a raw-capable terminal. */
  plain?: boolean;
  /** Process-like seam for exit/signal handling while a menu is open. */
  process?: SignalSource;
}

interface RawInput {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

const CSI = "\u001b[";
const LONE_ESC_MS = 50;
const MENU_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Prompts and echo go to stderr so stdout stays a single JSON document.
 * `select` (arrow-key menus) exists only when the input is a TTY with
 * `setRawMode` and `plain` is not set. It resolves undefined when the menu
 * would not fit the terminal (the caller then asks with a typed menu).
 */
export function terminalIO(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: TerminalOptions = {},
): WizardIO {
  const style = options.style ?? plainStyle;
  const proc: SignalSource = options.process ?? process;
  const rl = createInterface({ input, output, terminal: true });
  let closed = false;
  let waiting: ((value: null) => void) | null = null;
  // Shared by menus and readline so a CR and its LF never count as two Enters,
  // even when a terminal or paste delivers them in separate reads.
  const cr: CarriageReturn = { at: Number.NEGATIVE_INFINITY };
  const wrapped: Array<(...args: unknown[]) => void> = [];
  for (const listener of input.listeners("keypress") as Array<
    (...args: unknown[]) => void
  >) {
    const filter = (str?: unknown, ...rest: unknown[]) => {
      if (str === "\n" && Date.now() - cr.at <= CRLF_WINDOW_MS) {
        cr.at = Number.NEGATIVE_INFINITY;
        return;
      }
      cr.at = str === "\r" ? Date.now() : Number.NEGATIVE_INFINITY;
      listener(str, ...rest);
    };
    input.removeListener("keypress", listener);
    input.on("keypress", filter);
    wrapped.push(filter);
  }
  rl.once("close", () => {
    closed = true;
    for (const filter of wrapped) input.removeListener("keypress", filter);
    waiting?.(null);
    waiting = null;
  });
  rl.on("SIGINT", () => rl.close());
  const raw = input as unknown as RawInput;
  const interactive =
    !options.plain &&
    raw.isTTY === true &&
    typeof raw.setRawMode === "function";

  const select = (
    question: string,
    choices: SelectOption[],
    defaultIndex: number,
  ): Promise<number | null | undefined> =>
    new Promise((resolveSelect, rejectSelect) => {
      if (closed) return resolveSelect(null);
      const rows = (output as { rows?: number }).rows;
      const columns = (output as { columns?: number }).columns || 80;
      // Cursor-up cannot go above the screen top, so a menu as tall as the
      // terminal would leave stale frames: let the caller use a typed menu.
      if (
        rows &&
        rowsFor(
          renderSelect(style, question, choices, defaultIndex, defaultIndex),
          columns,
        ) >= rows
      )
        return resolveSelect(undefined);
      // Readline owns echo: take its keypress listeners and pause it while the
      // menu runs, then hand both back untouched.
      const keypress = input.listeners("keypress") as Array<
        (...args: unknown[]) => void
      >;
      input.removeAllListeners("keypress");
      rl.pause();
      // Readline keeps the terminal raw while it is open; hand that back.
      const restoreRaw = raw.isRaw ?? true;
      let state: SelectState = { index: defaultIndex, count: choices.length };
      let drawn = 0;
      const parser = createKeyParser(cr);
      let escTimer: ReturnType<typeof setTimeout> | null = null;
      const clear = () => {
        if (drawn > 0) output.write(`\r${CSI}${drawn}A${CSI}J`);
        drawn = 0;
      };
      const draw = () => {
        clear();
        const lines = renderSelect(
          style,
          question,
          choices,
          defaultIndex,
          state.index,
        );
        output.write(lines.map((line) => `${line}\n`).join(""));
        drawn = rowsFor(lines, columns);
      };
      let finished = false;
      const onEnd = () => finish(null);
      const onData = (chunk: Buffer | string) => {
        try {
          if (escTimer) clearTimeout(escTimer);
          escTimer = null;
          for (const key of parser.push(String(chunk))) {
            const step = reduceSelect(state, key);
            state = step.state;
            if (step.done === "confirm") return finish(state.index);
            if (step.done === "abort") return finish(null);
          }
          if (parser.pending()) {
            escTimer = setTimeout(() => {
              escTimer = null;
              parser.flush();
            }, LONE_ESC_MS);
          }
          draw();
        } catch (error) {
          finish(null, error);
        }
      };
      // Death by signal or exit while the menu is open must not leave the
      // cursor hidden or the terminal raw.
      const restoreTerminal = () => {
        try {
          output.write(`${CSI}?25h`);
          raw.setRawMode?.(false);
        } catch {
          // Best effort while dying.
        }
      };
      const handlers = MENU_SIGNALS.map((signal) => {
        const handler = () => {
          restoreTerminal();
          uninstall();
          // Handlers removed: re-raise so the default action applies.
          proc.kill(proc.pid, signal);
        };
        return [signal, handler] as const;
      });
      const uninstall = () => {
        proc.off("exit", restoreTerminal);
        for (const [signal, handler] of handlers) proc.off(signal, handler);
      };
      const finish = (result: number | null, error?: unknown) => {
        if (finished) return;
        finished = true;
        if (escTimer) clearTimeout(escTimer);
        try {
          uninstall();
          input.removeListener("data", onData);
          input.removeListener("end", onEnd);
          input.removeListener("error", onEnd);
          clear();
          if (result !== null && !error)
            output.write(`${question} ${choices[result]?.label ?? ""}\n`);
        } catch (cleanup) {
          error ??= cleanup;
        } finally {
          try {
            output.write(`${CSI}?25h`);
            // After EOF readline already closed and turned raw mode off.
            raw.setRawMode?.(closed ? false : restoreRaw);
          } catch (cleanup) {
            error ??= cleanup;
          }
          if (!closed) {
            for (const listener of keypress) input.on("keypress", listener);
            rl.resume();
          }
          if (error) rejectSelect(error);
          else resolveSelect(result);
        }
      };
      try {
        proc.on("exit", restoreTerminal);
        for (const [signal, handler] of handlers) proc.on(signal, handler);
        raw.setRawMode?.(true);
        output.write(`${CSI}?25l`);
        input.on("data", onData);
        input.once("end", onEnd);
        input.once("error", onEnd);
        input.resume();
        draw();
      } catch (error) {
        finish(null, error);
      }
    });

  return {
    ask: (question) =>
      new Promise((resolveAnswer) => {
        if (closed) return resolveAnswer(null);
        waiting = resolveAnswer as (value: null) => void;
        rl.question(question, (answer) => {
          waiting = null;
          resolveAnswer(answer);
        });
      }),
    write: (text) => void output.write(text),
    close: () => rl.close(),
    ...(interactive ? { select } : {}),
  };
}

export { SetupAborted, SetupError };
