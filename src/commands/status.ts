import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config, State } from "../contracts.ts";
import { isProcessAlive } from "../liveness.ts";
import { readBoundedJson } from "../migrate.ts";
import { printablePath } from "../project.ts";
import {
  cleanupNotice,
  leaseHolder,
  liveAgents,
  unconfirmedCleanups,
  unsupervisedNotice,
  unsupervisedRunsIn,
} from "../run-ownership.ts";
import { type Invocation, optional, output } from "./shared.ts";

/**
 * Controls no supervisor has consumed yet, oldest first. After a fault the file
 * of a consumed command can stay in the queue until the next start.
 */
async function pendingControls(directory: string, state: State | null) {
  const consumed = new Set(state?.commands);
  const pending: Array<{
    id: string;
    action: string;
    at: string | null;
    ageMs: number | null;
  }> = [];
  try {
    for (const file of await readdir(join(directory, "commands"))) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file) || consumed.has(file)) continue;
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
  return pending;
}
/** The state in the operator's terms: what is wanted, and what is observed. */
function supervisorView(
  state: State | null,
  config: Config | null,
  desired: { desiredRunning?: boolean } | null,
  pending: Awaited<ReturnType<typeof pendingControls>>,
) {
  // A killed supervisor leaves `running: true` behind, so check its PID.
  const alive = state?.running === true && isProcessAlive(state.pid);
  // Controls queued before the first start must be visible too.
  if (!state)
    return pending.length
      ? {
          supervisor: {
            intent: null,
            observed: "not-started",
            heartbeatAgeMs: null,
            held: false,
          },
          lanes: {},
          pendingControls: pending,
          recentControls: [],
        }
      : null;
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
              state.instanceHeld === true || (state.held ?? []).includes(id),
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
  return {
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

export async function statusCommand(invocation: Invocation) {
  const { directory, rest, unverifiedLegacyDirectory } = invocation;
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
  if (leaseHolder(directory) === null)
    for (const doubt of liveAgents(directory).doubts)
      console.error(`crewplane: ${printablePath(doubt)}`);
  const cleanups = unconfirmedCleanups(Object.values(state?.records ?? {}));
  for (const run of cleanups) console.error(`crewplane: ${cleanupNotice(run)}`);
  const pending = await pendingControls(directory, state);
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
    view: supervisorView(state, config, desired, pending),
    ...(unsupervisedRuns.length ? { unsupervisedRuns } : {}),
    ...(cleanups.length ? { unconfirmedCleanups: cleanups } : {}),
    ...(unverifiedLegacy === undefined ? {} : { unverifiedLegacy }),
  });
}
