import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "./contracts.ts";
import {
  type BindingIdentity,
  checkBinding,
  checkControlDirectory,
  legacySupervisorDirectory,
} from "./control.ts";
import {
  type BinaryProbe,
  type DoctorProblem,
  type DoctorProblemCode,
  effectiveBinary,
  failureMessage,
  inspectBinary,
} from "./doctor.ts";
import { validState } from "./engine/control-policy.ts";
import {
  harnessCapabilities,
  instructionFileProblem,
  validHarness,
} from "./engine/harness.ts";
import { validateConfig } from "./engine/supervisor.ts";
import { storageFault } from "./io.ts";
import { legacyPresent } from "./migrate.ts";
import { invalidPrivateState } from "./private-json.ts";
import {
  coordinatorOf,
  printablePath,
  type Roles,
  reviewersOf,
} from "./project.ts";

/**
 * The configuration half of `crewplane doctor`, shared with the dashboard's
 * `/api/config` so the two cannot drift. Reads the private control directory
 * and probes binaries (never runs them); every failure becomes a problem.
 */
export const lanePermissions = (lane: Config["lanes"][string]) => {
  switch (lane.harness ?? "codex") {
    case "pi":
      return "no-tools";
    case "claude":
      return `permission-mode:${lane.claudePermissionMode}`;
    case "opencode":
      return lane.opencodeAuto === true ? "auto-approve" : "harness-configured";
    default:
      return "harness-controlled";
  }
};

export interface DoctorLaneReport {
  id: string;
  harness: string;
  binary: BinaryProbe;
  capabilities: unknown;
  permissions: string;
  model: unknown;
  instructions: string;
  passEnv: unknown;
  budgets: { maxRunsPerHour: number | null; maxRunMinutes: number | null };
  claude: Record<string, unknown> | null;
  opencode: Record<string, unknown> | null;
}

/** One probed binary: a harness's effective binary, or the top-level default. */
export interface BinaryStatus {
  harness: string;
  path: string | null;
  ok: boolean;
  code: DoctorProblemCode | null;
  problem: string | null;
}

export interface ConfigInspection {
  config: Config | null;
  configState: "valid" | "invalid" | "not-configured";
  legacyLayout: boolean;
  /** Legacy-layout and configuration problems, in doctor's order. */
  configProblems: DoctorProblem[];
  /** Per-lane instruction and binary problems, then the default binary. */
  binaryProblems: DoctorProblem[];
  harnesses: DoctorLaneReport[];
  defaultBinary: BinaryProbe | null;
  binaries: BinaryStatus[];
  /** Why the global instructions file is unusable, or null. */
  globalInstructionsProblem: string | null;
  /** True when `limits.maxLanes` stopped the per-lane inspection short. */
  lanesTruncated: boolean;
  /** True when `limits.maxProblems` dropped later problems. */
  problemsTruncated: boolean;
}

/**
 * Optional bounds for callers that serve this inspection to a client (the
 * dashboard). `crewplane doctor` passes none, so it inspects everything and
 * reads files exactly as before.
 */
export interface InspectionLimits {
  /** Lanes inspected (and binaries probed for); later lanes are skipped. */
  maxLanes?: number;
  /** Problems returned, configuration problems first. */
  maxProblems?: number;
  /**
   * Reads the stored configuration: parsed JSON, `null` when the file does not
   * exist, a throw for anything unreadable (symlink, oversized, malformed).
   */
  readJson?: (path: string) => Promise<unknown>;
}

async function optionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function inspectConfiguration(input: {
  root: string;
  store: string;
  controlDir: string;
  instructionsPath: string;
  limits?: InspectionLimits;
}): Promise<ConfigInspection> {
  const { root, store, controlDir } = input;
  const limits = input.limits ?? {};
  const maxLanes = limits.maxLanes ?? Number.POSITIVE_INFINITY;
  const readJson = limits.readJson ?? optionalJson;
  let lanesTruncated = false;
  const configProblems: DoctorProblem[] = [];
  const binaryProblems: DoctorProblem[] = [];
  let config: Config | null = null;
  let configState: ConfigInspection["configState"] = "not-configured";
  const legacyLayout = legacyPresent(legacySupervisorDirectory(store));
  if (legacyLayout)
    configProblems.push({
      code: "LEGACY_LAYOUT",
      message:
        "Legacy supervisor state is in the project store and is not used; run `crewplane migrate`",
    });
  try {
    checkControlDirectory(controlDir);
    config = (await readJson(join(controlDir, "config.json")).catch(() => {
      // One wording for every reader and cause; the path is private.
      throw new Error(
        "The installed configuration file cannot be read as JSON. Install it again with crewplane configure --file PATH",
      );
    })) as Config | null;
  } catch (error) {
    configState = "invalid";
    configProblems.push({
      code: "CONFIG_INVALID",
      message: failureMessage(error, "Configuration is unreadable"),
    });
  }
  if (config) {
    try {
      // Binaries are probed per lane below, so a missing one must not hide
      // the first other configuration error.
      validateConfig(config, { checkBinary: false });
      configState = "valid";
    } catch (error) {
      configState = "invalid";
      configProblems.push({
        code: "CONFIG_INVALID",
        message: failureMessage(error, "Configuration is invalid"),
      });
    }
  } else if (configState === "not-configured")
    configProblems.push({
      code: "CONFIG_MISSING",
      message:
        "Project is not configured; run crewplane setup (or crewplane configure --file PATH with your own file)",
    });
  const reportedPaths = new Set<string>();
  const binaries: BinaryStatus[] = [];
  const probeFor = async (harness: string, path?: string, lane?: string) => {
    const { probe, code } = await inspectBinary(path, harness);
    if (code && !(probe.path !== null && reportedPaths.has(probe.path))) {
      binaryProblems.push({
        code,
        ...(lane === undefined ? {} : { lane }),
        message: probe.problem ?? "binary unusable",
      });
      if (probe.path !== null) reportedPaths.add(probe.path);
    }
    if (!binaries.some((b) => b.harness === harness))
      binaries.push({
        harness,
        path: probe.path,
        ok: probe.ok,
        code: code ?? null,
        problem: probe.problem ?? null,
      });
    return probe;
  };
  const harnesses: DoctorLaneReport[] = [];
  let laneFailures = 0;
  if (config && typeof config.lanes === "object" && config.lanes)
    for (const [id, lane] of Object.entries(config.lanes)) {
      if (harnesses.length + laneFailures >= maxLanes) {
        lanesTruncated = true;
        break;
      }
      try {
        if (typeof lane !== "object" || lane === null || Array.isArray(lane))
          throw new Error("Lane is invalid");
        const harness = lane.harness ?? "codex";
        if (!validHarness(harness)) throw new Error("Unsupported harness");
        const instructions = lane.instructionsPath
          ? (instructionFileProblem(root, lane.instructionsPath) ?? "ok")
          : "none";
        if (instructions !== "none" && instructions !== "ok")
          binaryProblems.push({
            code: "INSTRUCTIONS_INVALID",
            lane: id,
            message: instructions,
          });
        harnesses.push({
          id,
          harness,
          binary: await probeFor(
            harness,
            effectiveBinary(config ?? {}, harness),
            id,
          ),
          capabilities: harnessCapabilities[harness],
          permissions: lanePermissions(lane),
          model: lane.piModel ?? lane.model ?? null,
          instructions,
          passEnv: lane.passEnv ?? [],
          budgets: {
            maxRunsPerHour: lane.maxRunsPerHour ?? null,
            maxRunMinutes: lane.maxRunMinutes ?? null,
          },
          claude:
            lane.harness === "claude"
              ? {
                  mcp: lane.claudeMcp ?? null,
                  settingSources: lane.claudeSettingSources ?? null,
                  tools: lane.claudeTools ?? null,
                  allowedTools: lane.claudeAllowedTools ?? null,
                  disallowedTools: lane.claudeDisallowedTools ?? null,
                  maxCostUsdPerRun: lane.maxCostUsdPerRun ?? null,
                }
              : null,
          opencode:
            lane.harness === "opencode"
              ? {
                  agent: lane.opencodeAgent ?? null,
                  auto: lane.opencodeAuto === true,
                }
              : null,
        });
      } catch (error) {
        laneFailures += 1;
        binaryProblems.push({
          code: "CONFIG_INVALID",
          lane: id,
          message: failureMessage(error, "Lane is invalid"),
        });
      }
    }
  // The top-level binary is probed itself, even when no lane resolves to it;
  // a failure already reported for the same path by a lane is not repeated.
  const defaultBinary = config?.binary
    ? await probeFor("default", config.binary)
    : null;
  let problemsTruncated = false;
  if (limits.maxProblems !== undefined) {
    const room = Math.max(0, limits.maxProblems - configProblems.length);
    if (configProblems.length > limits.maxProblems) {
      configProblems.length = limits.maxProblems;
      problemsTruncated = true;
    }
    if (binaryProblems.length > room) {
      binaryProblems.length = room;
      problemsTruncated = true;
    }
  }
  return {
    config,
    configState,
    legacyLayout,
    configProblems,
    binaryProblems,
    harnesses,
    defaultBinary,
    binaries,
    globalInstructionsProblem: instructionFileProblem(
      root,
      input.instructionsPath,
    ),
    lanesTruncated,
    problemsTruncated,
  };
}

/**
 * Why the roles of `crewplane.json` have no agent to fill them, or null. Lane
 * IDs are matched to roles by name, so a configuration can be valid while no
 * coordinator or no reviewer will ever run.
 */
export function roleNotice(roles: Roles, lanes: unknown): string | null {
  if (!lanes || typeof lanes !== "object") return null;
  const enabled = (id: string) =>
    (lanes as Config["lanes"])[id]?.enabled === true;
  const coordinator = coordinatorOf(roles);
  const reviewers = reviewersOf(roles);
  const missing = [
    ...(enabled(coordinator)
      ? []
      : [
          `the coordinator ${printablePath(coordinator)} (nothing will assign or accept tasks)`,
        ]),
    ...(!reviewers.length || reviewers.some(enabled)
      ? []
      : [
          `any reviewer among ${reviewers.map(printablePath).join(", ")} (nothing will review work)`,
        ]),
  ];
  if (!missing.length) return null;
  return `The configuration has no enabled agent for ${missing.join(" or ")}. Agent IDs must match crewplane.json: rename or enable agents under "lanes", or change the roles, then run crewplane configure --file PATH again`;
}

/**
 * Whether the supervisor and the control verbs could write their files, tried
 * with a small file that is removed again. Null when they can, or when there
 * is no control directory yet.
 */
export async function inspectControlWrites(
  controlDir: string,
): Promise<DoctorProblem | null> {
  try {
    if (!checkControlDirectory(controlDir)) return null;
  } catch {
    return null; // Already reported with the configuration.
  }
  const commands = join(controlDir, "commands");
  for (const directory of [
    controlDir,
    ...(existsSync(commands) ? [commands] : []),
  ]) {
    // Not a name that the supervisor or the queue reads.
    const path = join(directory, `.doctor-${randomUUID()}.tmp`);
    try {
      // As much as a small state: an almost full disk still takes a few bytes.
      await writeFile(path, " ".repeat(65536), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    } catch (error) {
      const cause =
        storageFault(error) ??
        (error as NodeJS.ErrnoException).code ??
        "write failed";
      return {
        code: "CONTROL_UNWRITABLE",
        message: `The control directory cannot be written: ${printablePath(directory)}: ${cause}. Until it can, pause, stop and cancel are not queued and the supervisor cannot record anything. Free space there or restore write access`,
      };
    } finally {
      await rm(path, { force: true }).catch(() => {});
    }
  }
  return null;
}

/** A regular file holding JSON that passes `valid`, or no file at all. */
function usableJson(path: string, valid: (value: unknown) => boolean) {
  try {
    return (
      lstatSync(path).isFile() && valid(JSON.parse(readFileSync(path, "utf8")))
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * The checks `start` and `status` make beyond the configuration: the store is
 * bound to this control directory and the supervisor's files are readable.
 */
export function inspectSupervisorFiles(input: {
  store: string;
  controlDir: string;
  identity: BindingIdentity;
  legacyLayout: boolean;
}): DoctorProblem[] {
  const { controlDir } = input;
  try {
    checkControlDirectory(controlDir);
  } catch {
    return []; // Already reported with the configuration.
  }
  const problems: DoctorProblem[] = [];
  // An older layout has no binding yet; `migrate` creates it.
  if (!input.legacyLayout)
    try {
      checkBinding(input.store, controlDir, input.identity);
    } catch (error) {
      problems.push({
        code: "BINDING_INVALID",
        message: failureMessage(error, "Control binding cannot be verified"),
      });
    }
  for (const [name, valid] of [
    ["state.json", validState],
    ["desired.json", (v: unknown) => typeof v === "object" && v !== null],
  ] as const)
    if (!usableJson(join(controlDir, name), valid))
      problems.push({
        code: "STATE_INVALID",
        message: `${invalidPrivateState(join(controlDir, name))}`,
      });
  return problems;
}
