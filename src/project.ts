import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { gitEnvironment } from "./environment.ts";
import { readPrivateJson } from "./private-json.ts";

/** Shape only: whether a format is registered is decided by the composition root (src/board.ts). */
const roadmapFormatShape = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Canonicalize existing ancestors without creating a store during discovery.
 * `lenient` returns the plain path when it cannot be resolved, for commands
 * that must work without the board.
 */
function canonicalStore(path: string, lenient = false): string {
  let current = resolve(path);
  const missing: string[] = [];
  while (true) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (lenient) return resolve(path);
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.push(basename(current));
      current = parent;
    }
  }
}
export const validId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value) &&
  !Object.hasOwn(Object.prototype, value) &&
  !["prototype", "all"].includes(value);
export const validTaskId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
/** Terminal-safe rendering: untrusted paths never carry control bytes out. */
export const printablePath = (value: string) => value.replace(/\p{Cc}/gu, "?");
export type ReviewerRole = "code" | "visual";
export const reviewerRoleOf = (
  config: Roles | null | undefined,
  id: string,
): ReviewerRole => config?.reviewerRoles?.[id] ?? "code";
export interface Roles {
  reviewerRoles?: Record<string, ReviewerRole>;
  coordinator?: string;
  reviewers?: string[];
}
/** Single source of default role names; projects override them through policy. */
export const defaultCoordinatorRole = "coordinator";
export const defaultReviewerRoles: readonly string[] = ["reviewer", "visual"];
export const coordinatorOf = (config?: Roles | null) =>
  config?.coordinator ?? defaultCoordinatorRole;
export const reviewersOf = (config?: Roles | null) =>
  config?.reviewers ?? [...defaultReviewerRoles];
export interface ProjectPolicy extends Roles {
  version: 1 | 2;
  requiredVersion?: string;
  promptFiles?: Record<string, string[]>;
  tasksPath: string;
  planPath: string;
  statusPath: string;
  instructionsPath: string;
  /** "none" or the key of a registered profile (checked where the policy is used, not here). */
  roadmapFormat?: string;
}
const exactVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
/** A project pinned to a release this executable is not, with where to look. */
export class ProjectVersionError extends Error {
  readonly required: string;
  readonly running: string;
  readonly policyPath: string;
  constructor(pin: {
    required: string;
    running: string;
    policyPath: string;
  }) {
    super(
      `Project requires Crewplane ${pin.required}; running ${pin.running}. Install the required release before running project commands.`,
    );
    this.name = "ProjectVersionError";
    this.required = pin.required;
    this.running = pin.running;
    this.policyPath = pin.policyPath;
  }
}
export const defaultPolicy: ProjectPolicy = {
  version: 1,
  roadmapFormat: "none",
  coordinator: defaultCoordinatorRole,
  reviewers: [...defaultReviewerRoles],
  reviewerRoles: { visual: "visual" },
  tasksPath: "tasks",
  planPath: "PLAN.md",
  statusPath: "STATUS.md",
  instructionsPath: "AGENTS.md",
};
const policyKeys = [
  "version",
  "requiredVersion",
  "roadmapFormat",
  "coordinator",
  "reviewers",
  "reviewerRoles",
  "promptFiles",
  "tasksPath",
  "planPath",
  "statusPath",
  "instructionsPath",
];
const maxPolicyBytes = 256 * 1024;
/** Policy is committed repository content: no symlinks, FIFOs or unbounded reads. */
function readPolicyFile(path: string): string {
  const handle = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(handle);
    if (!info.isFile() || info.size > maxPolicyBytes)
      throw new Error("Invalid crewplane.json");
    return readFileSync(handle, "utf8");
  } finally {
    closeSync(handle);
  }
}
export function projectPolicy(
  root: string,
  options: { checkVersion?: boolean } = {},
): ProjectPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(readPolicyFile(`${root}/crewplane.json`));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return { ...defaultPolicy };
    // Name the failure class only: parser text can echo file content.
    throw new Error(
      error instanceof SyntaxError
        ? "Invalid crewplane.json: not valid JSON"
        : code
          ? `Invalid crewplane.json: cannot be read (${code})`
          : "Invalid crewplane.json",
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid project policy");
  const p = { ...defaultPolicy, ...raw } as ProjectPolicy;
  if (!("reviewerRoles" in raw))
    p.reviewerRoles = Object.fromEntries(
      Object.entries(defaultPolicy.reviewerRoles ?? {}).filter(
        ([id]) => Array.isArray(p.reviewers) && p.reviewers.includes(id),
      ),
    );
  if (p.version === 1 && ("requiredVersion" in raw || "promptFiles" in raw))
    throw new Error(
      "requiredVersion and promptFiles require project policy version 2",
    );
  // The pin is decoded before roles and schema version so a project owned by a
  // newer release names the pin instead of an unrelated policy error.
  if (p.requiredVersion !== undefined) {
    if (
      typeof p.requiredVersion !== "string" ||
      !exactVersion.test(p.requiredVersion)
    )
      throw new Error("requiredVersion must be an exact release version");
    if (p.requiredVersion !== pkg.version && options.checkVersion !== false)
      throw new ProjectVersionError({
        required: p.requiredVersion,
        running: pkg.version,
        policyPath: join(root, "crewplane.json"),
      });
  }
  if (![1, 2].includes(p.version))
    throw new Error(
      "Unsupported project policy version in crewplane.json; use 1 or 2",
    );
  if (
    !roadmapFormatShape.test(p.roadmapFormat ?? "none") ||
    !validId(p.coordinator) ||
    !Array.isArray(p.reviewers) ||
    !p.reviewers.every(validId) ||
    new Set([p.coordinator, ...p.reviewers]).size !== p.reviewers.length + 1
  )
    throw new Error(
      "Invalid project roles in crewplane.json: check roadmapFormat, coordinator and reviewers (each a different agent ID)",
    );
  if (
    !p.reviewerRoles ||
    typeof p.reviewerRoles !== "object" ||
    Array.isArray(p.reviewerRoles) ||
    Object.entries(p.reviewerRoles).some(
      ([id, role]) =>
        !p.reviewers?.includes(id) || !["code", "visual"].includes(role),
    )
  )
    throw new Error("Invalid reviewer roles");
  for (const path of [
    p.tasksPath,
    p.planPath,
    p.statusPath,
    p.instructionsPath,
  ])
    validateProjectPath(path);
  // Git object paths (SHA:tasks/ID.md) do not collapse repeated separators.
  p.tasksPath = p.tasksPath.replace(/\/+/g, "/").replace(/\/$/, "");
  if (p.promptFiles !== undefined) {
    if (
      !p.promptFiles ||
      typeof p.promptFiles !== "object" ||
      Array.isArray(p.promptFiles) ||
      Object.keys(p.promptFiles).length > 64
    )
      throw new Error("Invalid project promptFiles");
    for (const [agent, files] of Object.entries(p.promptFiles)) {
      if (
        !validId(agent) ||
        !Array.isArray(files) ||
        files.length > 16 ||
        new Set(files).size !== files.length
      )
        throw new Error("Invalid agent prompt file list");
      for (const path of files) validateProjectPath(path, true);
    }
  }
  return p;
}

/** Why the policy cannot be used, or null. Never echoes file content. */
export function policyError(root: string): string | null {
  try {
    projectPolicy(root, { checkVersion: false });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid crewplane.json";
  }
}
/**
 * Says which keys of crewplane.json mean nothing to this release: they are
 * ignored, so a misspelled one silently leaves its default in force. Null when
 * there are none, or the file cannot be read (which is reported on its own).
 */
export function unknownPolicyKeysNotice(root: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readPolicyFile(`${root}/crewplane.json`));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const unknown = Object.keys(raw)
    .filter((key) => key !== "$schema" && !policyKeys.includes(key))
    .map((key) => printablePath(key.slice(0, 64)));
  if (!unknown.length) return null;
  return `crewplane.json has ${unknown.length === 1 ? "a key" : "keys"} Crewplane does not know and ignores: ${unknown.slice(0, 10).join(", ")}${unknown.length > 10 ? ` and ${unknown.length - 10} more` : ""}. Known keys: ${policyKeys.join(", ")}`;
}

/**
 * Repoint the primary checkout's pin at `version`, preserving every other key
 * and the file's formatting. Pins are policy, so callers keep the guards
 * (policy version, no live supervisor) and confirmation in the CLI.
 */
export function writeProjectPin(
  root: string,
  version: string,
): { file: string; from: string; changed: boolean } {
  const file = join(root, "crewplane.json");
  let original: string;
  let parsed: unknown;
  try {
    original = readFileSync(file, "utf8");
    parsed = JSON.parse(original);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error("Project has no crewplane.json to pin");
    throw new Error("Invalid crewplane.json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid crewplane.json");
  const policy = parsed as Record<string, unknown>;
  if (policy.version !== 2)
    throw new Error("requiredVersion requires project policy version 2");
  const from = policy.requiredVersion;
  if (typeof from !== "string" || !exactVersion.test(from))
    throw new Error(
      "Project is not pinned; add requiredVersion under project policy version 2",
    );
  if (!exactVersion.test(version))
    throw new Error("Pin target must be an exact release version");
  if (from === version) return { file, from, changed: false };
  const stat = lstatSync(file);
  if (!stat.isFile())
    throw new Error("crewplane.json must be a regular file to be repinned");
  const temporary = join(root, `.crewplane.json.${process.pid}.tmp`);
  // Rewrite only the pinned value so the commit diff is one line; fall back to a
  // full re-serialize when the file does not hold exactly one pin field.
  const field = /("requiredVersion"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
  const content =
    [...original.matchAll(field)].length === 1
      ? original.replace(
          field,
          (_match, head: string) => `${head}${JSON.stringify(version)}`,
        )
      : `${JSON.stringify({ ...policy, requiredVersion: version }, null, 2)}\n`;
  try {
    writeFileSync(temporary, content, { mode: stat.mode & 0o777 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return { file, from, changed: true };
}

export function validateProjectPath(
  path: unknown,
  promptFile = false,
): asserts path is string {
  if (
    typeof path !== "string" ||
    !path ||
    isAbsolute(path) ||
    path.includes("\\") ||
    path
      .split("/")
      .some((x) =>
        (promptFile
          ? ["", ".", "..", ".git", ".crewplane-state", ".crewplane-local"]
          : [".", "..", ".git"]
        ).includes(x),
      ) ||
    /[\p{Cc}]/u.test(path)
  )
    throw new Error("Project document paths must be safe relative paths");
}

export function discoverProject(
  cwd: string,
  options: { lenientStore?: boolean } = {},
) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: gitEnvironment(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  if (!existsSync(cwd))
    throw new Error(`Project path does not exist: ${printablePath(cwd)}`);
  let bare: string;
  try {
    bare = git("rev-parse", "--is-bare-repository");
  } catch {
    throw new Error(
      "Not a git repository (use --project PATH, or run git init first)",
    );
  }
  if (bare === "true")
    throw new Error("Crewplane requires a non-bare Git project");
  const root = realpathSync.native(git("rev-parse", "--show-toplevel"));
  const common = realpathSync.native(
    git("rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  const gitDir = realpathSync.native(git("rev-parse", "--absolute-git-dir"));
  const reportedPrimary = git("worktree", "list", "--porcelain", "-z")
    .split("\0")[0]
    ?.slice("worktree ".length);
  let primary = gitDir === common ? root : reportedPrimary;
  if (reportedPrimary === common && gitDir !== common) {
    try {
      // Agents can write the common Git directory: never block on a FIFO.
      const read = readPrivateJson(join(common, "crewplane-project.json"));
      if (read.kind !== "value") throw new Error("Invalid primary binding");
      const binding = read.value as {
        version: number;
        root: string;
        common: string;
      };
      if (
        binding.version !== 1 ||
        binding.common !== common ||
        typeof binding.root !== "string"
      )
        throw new Error("Invalid primary binding");
      primary = realpathSync.native(binding.root);
      const actualCommon = execFileSync(
        "git",
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        {
          cwd: primary,
          env: gitEnvironment(),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
      if (realpathSync.native(actualCommon) !== common)
        throw new Error("Primary binding belongs to another repository");
    } catch {
      throw new Error(
        "Initialize Crewplane in the primary checkout before using a linked worktree with a separate Git directory",
      );
    }
  }
  if (!primary || !isAbsolute(primary))
    throw new Error("Cannot resolve primary worktree");
  if (
    process.env.CREWPLANE_COORD_DIR &&
    !isAbsolute(process.env.CREWPLANE_COORD_DIR)
  )
    throw new Error("CREWPLANE_COORD_DIR must be an absolute shared path");
  const primaryRoot = realpathSync.native(primary);
  return {
    root,
    common,
    primary: primaryRoot,
    /** Board: tasks, messages, evidence, traces. Agents may write it. */
    store: canonicalStore(
      process.env.CREWPLANE_COORD_DIR || join(primaryRoot, ".crewplane-state"),
      options.lenientStore === true,
    ),
  };
}

export const defaultImplementerId = "implementer";

/** The command that gives a committed task card to the lane that does it. */
export const assignCommand = (
  coordinator: string,
  task: string,
  owner: string,
) =>
  `crewplane agents assign --agent ${coordinator} --task ${task} --owner ${owner} --ref HEAD --text "Do what the task card says"`;
