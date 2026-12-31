import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import type { Config, Lane, RecordState, State } from "../../contracts.ts";
import { durableMkdir, publishJson } from "../../io.ts";
import type { probeProcess } from "../../liveness.ts";
import { invalidPrivateState, readPrivateJson } from "../../private-json.ts";
import {
  assertNoUnsupervisedRuns,
  findUnsupervisedRuns,
  forgetOwnedRun,
  type OwnedRun,
} from "../../run-ownership.ts";
import { validState } from "../control-policy.ts";
import { countRun, startCosts } from "../cost-totals.ts";
import { pruneFailureLogs } from "../failure-log.ts";
import { assertSwitch, configuredModel } from "../harness.ts";
import { createTraceStore } from "../operational-traces.ts";
import { loadedScheduling } from "../scheduling.ts";
import type { Supervisor } from "./context.ts";
import { recordStart } from "./intent.ts";
import type { LaunchPad } from "./launch.ts";
import { returnNotes } from "./notes.ts";
import { emptyState, save, transition } from "./state.ts";

/**
 * The state an earlier supervisor left, once none of its runs can still be
 * alive. Writes nothing: a refused start changes nothing.
 */
export function readState(
  directory: string,
  statePath: string,
  probe: typeof probeProcess,
) {
  let state: State;
  let lost = false;
  const stored = readPrivateJson(statePath);
  if (stored.kind === "value" && validState(stored.value)) state = stored.value;
  else if (stored.kind === "absent") {
    state = emptyState();
    // `desired.json` is written by every start, so without a state the holds,
    // pauses and budgets it kept are lost: start nothing until a person says so.
    if (existsSync(join(directory, "desired.json"))) {
      state.instanceHeld = true;
      lost = true;
    }
  } else if (stored.kind === "value")
    throw new Error(
      `Invalid supervisor state: ${statePath} is JSON but not a usable state; inspect before starting. \`crewplane recover\` explains how to go on without it`,
    );
  else throw new Error(invalidPrivateState(statePath));
  const earlier = findUnsupervisedRuns(
    directory,
    Object.values(state.records),
    probe,
  );
  assertNoUnsupervisedRuns(earlier);
  if (lost)
    console.error(
      "crewplane: the supervisor state of an earlier start is missing, so its holds, pauses and run counts are lost. Every agent is held; inspect the worktrees, then run `crewplane resume --all true`",
    );
  state.version = 2;
  for (const record of Object.values(state.records))
    if (record.pauseKind === "decision" && !record.pauseId)
      record.pauseId = randomUUID();
  /** Runs of earlier supervisors that are proven to be over. */
  const endedRuns: OwnedRun[] = earlier.gone;
  return { state, endedRuns };
}

/**
 * Refuses a harness or session switch of a lane that was not drained. Part of
 * the checks before anything is written: a refusal that saved the state would
 * clear the `running` a crash left, and the next start would accept the switch.
 */
export function assertSwitches(
  directory: string,
  config: Config,
  state: State,
) {
  const latest = new Map<Lane, RecordState>();
  for (const r of Object.values(state.records).sort((a, b) =>
    (a.startedAt ?? "").localeCompare(b.startedAt ?? ""),
  ))
    latest.set(r.lane, r);
  for (const [lane, prior] of latest) {
    const configured = config.lanes[lane];
    if (!configured) continue;
    try {
      assertSwitch(configured, prior, state.running);
    } catch (error) {
      throw new Error(
        `Agent ${lane}: ${(error as Error).message}. ${switchAdvice(directory, prior, state.running)}`,
      );
    }
  }
}

/** The way on from a refused switch; `configure` is refused after a crash. */
function switchAdvice(directory: string, prior: RecordState, crashed: boolean) {
  if (!crashed && prior.status === "idle" && !prior.pid)
    return "It is drained and idle: give it a `sessionEpoch` it has not used before";
  const epoch = prior.sessionEpoch
    ? `sessionEpoch ${JSON.stringify(prior.sessionEpoch)}`
    : "no sessionEpoch";
  return `${crashed ? "The last supervisor did not stop cleanly" : `Its last run is ${prior.status}, not idle`}. Edit ${join(directory, "config.json")} to give it back harness ${JSON.stringify(prior.harness ?? "codex")} and ${epoch}, with the settings of that harness (\`enabled\` false starts no run). Then run \`crewplane start\`, clear its pauses with \`crewplane retry\`, \`resolve\` or \`resume\`, and run \`crewplane stop\`. After that, switch with a fresh sessionEpoch`;
}

/** Pauses what was running before: a person retries it. */
function adoptRecords({ config, state }: Supervisor) {
  for (const record of Object.values(state.records)) {
    returnNotes(state, record);
    if (record.status !== "running" && !record.pid && !record.processGroupId)
      continue;
    // Its output is lost, and with it any cost it reported.
    countRun(state, record, null, {
      observed: record.observedModel,
      configured: configuredModel(config.lanes[record.lane]),
    });
    if (!record.pid) {
      transition(state, record, "paused", "failure");
      record.reason =
        "Prior run has no child identity; inspect and retry explicitly";
      continue;
    }
    // Proven gone before the state was adopted (assertNoUnsupervisedRuns).
    delete record.pid;
    delete record.processGroupId;
    transition(state, record, "paused", "failure");
    record.reason =
      "Prior run interrupted; inspect worktree and retry explicitly";
  }
}

/** Takes the control plane over and publishes this supervisor's generation. */
export async function startUp(
  ctx: Supervisor,
  endedRuns: OwnedRun[],
): Promise<LaunchPad & { logsPrunedAt: number }> {
  const { commandsDir, directory, options, readBoard, state, store } = ctx;
  const traces = await createTraceStore(join(store, "operational-traces"));
  adoptRecords(ctx);
  startCosts(state);
  await traces.reconcile([]);
  state.scheduling = loadedScheduling(ctx.config);
  await recordStart(directory, "start", new Date().toISOString());
  ctx.previousGeneration = state.generation;
  state.generation = randomUUID();
  state.running = true;
  state.pid = process.pid;
  // Recorded so a mismatched CLI can name the release that reads the queue.
  state.supervisorVersion = pkg.version;
  state.draining = false;
  await save(ctx); // Publish the active generation before slow startup projections.
  for (const run of endedRuns) await forgetOwnedRun(directory, run.runId);
  await durableMkdir(commandsDir, { root: directory });
  await pruneFailureLogs(directory);
  const logsPrunedAt = Date.now();
  const schema = join(directory, "result-schema.json");
  await publishJson(schema, {
    type: "object",
    properties: {
      state: {
        type: "string",
        enum: ["working", "waiting", "ready", "needs_operator"],
      },
      summary: { type: "string", maxLength: 2000 },
    },
    required: ["state", "summary"],
    additionalProperties: false,
  });
  // Ignore old, already-serviced history on first startup. Pending tasks/reviews bootstrap separately.
  const initial = await readBoard(ctx.config.root);
  await save(ctx);
  options.onStarted?.();
  return { traces, schema, initial, logsPrunedAt };
}
