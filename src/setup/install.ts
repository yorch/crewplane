import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../contracts.ts";
import { bindControl, ensureControlDirectory } from "../control.ts";
import { instructionFileProblem } from "../engine/harness.ts";
import { validateConfig } from "../engine/supervisor.ts";
import { acquireSupervisor } from "../engine/supervisor-lease.ts";
import { publishJson } from "../io.ts";
import { isProcessAlive, validPid } from "../liveness.ts";
import { isLive, supervisorLiveness } from "../migrate.ts";
import { invalidPrivateState, setAside } from "../private-json.ts";
import type { ProjectPolicy } from "../project.ts";
import { liveAgents } from "../run-ownership.ts";

export interface InstallTarget {
  /** Primary project root; always overrides any `root` in the input. */
  root: string;
  /** Committed policy; its roles always override any roles in the input. */
  policy: Pick<ProjectPolicy, "coordinator" | "reviewers" | "reviewerRoles">;
  store: string;
  /** Verified private control directory. */
  directory: string;
  identity: { primaryRoot: string; gitCommon: string };
}

/** Roles come from committed policy, whatever the stored or given JSON says. */
export const applyPolicyRoles = <T extends object>(
  value: T,
  policy: InstallTarget["policy"],
) => ({
  ...value,
  coordinator: policy.coordinator,
  reviewers: policy.reviewers,
  reviewerRoles: policy.reviewerRoles,
});

/**
 * Decode untrusted runtime JSON exactly as `configure` always has: the project
 * supplies root and roles, validateConfig is the only decoder.
 */
export const decodeConfig = (
  value: Record<string, unknown>,
  target: Pick<InstallTarget, "root" | "policy">,
  options: { checkBinary?: boolean } = {},
) =>
  validateConfig(
    applyPolicyRoles(
      { ...value, root: target.root },
      target.policy,
    ) as unknown as Config,
    options,
  );

/**
 * The single install path shared by `configure --file` and `setup --install`:
 * validate, check lane instruction files, then publish under the private
 * control-directory lock, refusing while a supervisor state says it is running.
 * An installed file that cannot be read is set aside, never overwritten.
 */
export async function installConfig(
  value: Record<string, unknown>,
  target: InstallTarget,
  options: { requireStopped?: boolean } = {},
): Promise<Config> {
  const config = decodeConfig(value, target);
  for (const [laneId, lane] of Object.entries(config.lanes)) {
    if (!lane.instructionsPath) continue;
    const problem = instructionFileProblem(config.root, lane.instructionsPath);
    if (problem)
      throw new Error(`Lane ${laneId} instructions unavailable: ${problem}`);
  }
  await ensureControlDirectory(target.directory);
  await bindControl(target.store, target.directory, target.identity);
  const release = await acquireSupervisor(target.directory);
  try {
    const path = join(target.directory, "config.json");
    const damaged = await unreadable(path);
    const state = await readState(join(target.directory, "state.json"));
    const killed = damaged && leftByKill(target.directory, state);
    if (state?.running && !killed)
      throw new Error(
        "Stop and inspect the existing supervisor before replacing configuration",
      );
    // `setup --install` additionally refuses on supervisor liveness evidence
    // (the same oracle `pin` uses); `configure` keeps its recorded-state check.
    // Our own lock lease is not evidence of a supervisor.
    if (options.requireStopped) {
      const live = supervisorLiveness(target.directory, { skipLease: true });
      if (killed) live.heartbeat = null;
      if (isLive(live))
        throw new Error(
          `Stop and inspect the existing supervisor before replacing configuration (${[live.credible, live.heartbeat, live.children].filter(Boolean).join("; ")})`,
        );
    }
    const aside = damaged ? await setAside(path) : null;
    await publishJson(path, config).catch(async (error) => {
      // Never leave less than there was.
      if (aside) await rename(aside, path).catch(() => {});
      throw error;
    });
  } finally {
    await release();
  }
  return config;
}

/**
 * Why the stop confirmation cannot be recorded, or null when nothing says a
 * supervisor is running. Read-only; uses the recorded `running` flag and the
 * shared liveness oracle exactly as `pin` does.
 */
export async function stoppedProblem(
  directory: string,
): Promise<string | null> {
  const state = await readState(join(directory, "state.json"));
  const killed =
    (await unreadable(join(directory, "config.json"))) &&
    leftByKill(directory, state);
  if (state?.running && !killed)
    return "the control state says a supervisor is running";
  const live = supervisorLiveness(directory);
  if (killed) live.heartbeat = null;
  if (isLive(live))
    return `a supervisor appears to be live (${[live.credible, live.heartbeat, live.children].filter(Boolean).join("; ")})`;
  return null;
}

interface RecordedState {
  running?: boolean;
  pid?: number;
}
/** Whether a file is there that is not readable JSON. */
async function unreadable(path: string): Promise<boolean> {
  try {
    JSON.parse(await readFile(path, "utf8"));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}
/**
 * Whether `running` was only left behind by a killed supervisor: its process
 * is proven gone and no agent of it is, or may be, alive. `start` clears the
 * flag, but not with a configuration it cannot read, so only then this counts.
 */
function leftByKill(directory: string, state: RecordedState | null): boolean {
  if (!validPid(state?.pid) || isProcessAlive(state.pid)) return false;
  const { runs, doubts } = liveAgents(directory);
  return !runs.length && !doubts.length;
}
async function readState(path: string): Promise<RecordedState | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(invalidPrivateState(path));
  }
}
