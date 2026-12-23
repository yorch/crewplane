import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { adapters } from "../../adapters.ts";
import type { Config, RecordState, Work } from "../../contracts.ts";
import { coordinatorOf } from "../../project.ts";
import { noteAppliesTo } from "../control-policy.ts";
import { type Harness, harnessName } from "../harness.ts";
import { workdir } from "./checkout.ts";
import type { Board, Supervisor } from "./context.ts";
import { causeOf, gitLocation } from "./git.ts";
import { progress } from "./progress.ts";
import { boundedNotes, prompt } from "./prompt.ts";
import type { Run } from "./run.ts";
import { messageCursor } from "./seen.ts";
import { save, transition } from "./state.ts";

/** A run that is ready to start; nothing of it is running yet. */
export interface PreparedRun
  extends Pick<
    Run,
    | "work"
    | "record"
    | "runId"
    | "adapter"
    | "invocation"
    | "cwd"
    | "location"
    | "board"
    | "before"
    | "notes"
    | "logs"
    | "output"
  > {
  readonly promptText: string;
  /** The waiting notes that do not go to this run. */
  readonly otherNotes: string[];
}

/** Where Pi keeps its native sessions. */
export const piSessions = (directory: string) => join(directory, "pi-sessions");

/** The harness invocation of a record's next turn. */
export function command(
  config: Config,
  record: RecordState,
  schema: string,
  output: string,
  piSessionDirectory?: string,
) {
  return adapters[harnessName(config.lanes[record.lane])].invoke(
    { ...config, ...(piSessionDirectory ? { piSessionDirectory } : {}) },
    config.lanes[record.lane] ?? {},
    record,
    schema,
    output,
  );
}

function occupiedTaskScope(
  board: Board,
  occupiedTask: string | null,
  candidateTask: string,
) {
  if (occupiedTask === candidateTask) return true;
  const left = board.tasks.find((task) => task.id === occupiedTask)?.live?.scope
    ?.paths;
  const right = board.tasks.find((task) => task.id === candidateTask)?.live
    ?.scope?.paths;
  // Unknown retained ownership cannot establish disjoint writable scopes.
  if (!left || !right) return true;
  return left.some((path) =>
    right.some(
      (other) =>
        path === other ||
        path.startsWith(`${other}/`) ||
        other.startsWith(`${path}/`),
    ),
  );
}

/**
 * Pauses the earlier run whose processes may still be alive and which would
 * share a lane or files with this work; whether there is one.
 */
function pauseRetained({ state }: Supervisor, board: Board, work: Work) {
  const prior = Object.values(state.records).find(
    (r) =>
      (r.pid || r.processGroupId || r.cleanupUnverified) &&
      (r.lane === work.lane ||
        (r.status !== "running" &&
          work.task !== null &&
          occupiedTaskScope(board, r.task, work.task))),
  );
  if (!prior) return false;
  transition(state, prior, "paused", "failure");
  prior.reason = "Prior process ownership unverified; inspect before retry";
  return true;
}

/** The work's directory, or null once its failure is on record. */
async function checkOut(ctx: Supervisor, board: Board, work: Work) {
  const { state } = ctx;
  try {
    return await workdir(work, board, ctx.config);
  } catch (error) {
    const cause = causeOf(error);
    console.error(`Task checkout for ${work.lane} failed: ${cause}`);
    const failed: RecordState = {
      ...state.records[work.key],
      key: work.key,
      lane: work.lane,
      task: work.task,
      cwd: state.records[work.key]?.cwd ?? "",
      // Keeps the stored status so re-failing is not a change.
      status: state.records[work.key]?.status ?? "idle",
      // The cause comes first: lists show only the start of a reason.
      reason: `Task checkout failed: ${cause}. Inspect the worktree and its owner before retry`,
      seen: state.records[work.key]?.seen ?? [],
      runs: state.records[work.key]?.runs ?? [],
      noProgress: 0,
      inputTokens: state.records[work.key]?.inputTokens ?? 0,
      outputTokens: state.records[work.key]?.outputTokens ?? 0,
      finishedAt: new Date().toISOString(),
    };
    transition(state, failed, "paused", "failure");
    state.records[work.key] = failed;
    await save(ctx);
    return null;
  }
}

/** The record of work that has never run: messages before it count as seen. */
function freshRecord(initial: Board, board: Board, work: Work, cwd: string) {
  const record: RecordState = {
    key: work.key,
    lane: work.lane,
    task: work.task,
    cwd,
    status: "idle",
    reason: "",
    seen: [],
    ...messageCursor(
      initial.messages.filter((m) => {
        const deliveredAt = board.messages
          .filter((message) => work.events.includes(`message:${message.id}`))
          .map((message) => message.at)
          .sort()
          .at(0);
        return deliveredAt ? m.at < deliveredAt : true;
      }),
    ),
    runs: [],
    noProgress: 0,
    inputTokens: 0,
    outputTokens: 0,
    inputTokensKnown: false,
    outputTokensKnown: false,
  };
  return record;
}

/** Why the record's native session cannot continue here, or null when it can. */
function sessionMismatch(
  record: RecordState,
  cwd: string,
  harness: Harness,
  sessionEpoch: string | undefined,
) {
  if (record.cwd && record.cwd !== cwd)
    return "Native session checkout changed; inspect before retry";
  if (
    record.sessionId &&
    ((record.harness ?? "codex") !== harness ||
      record.sessionEpoch !== sessionEpoch)
  )
    return "Native session harness/epoch changed; inspect before retry";
  return null;
}

/** Makes one piece of work ready to start, or records on its lane why it is not. */
export async function prepare(
  ctx: Supervisor,
  schema: string,
  initial: Board,
  board: Board,
  work: Work,
): Promise<PreparedRun | null> {
  const { state, directory } = ctx;
  if (pauseRetained(ctx, board, work)) return null;
  const cwd = await checkOut(ctx, board, work);
  if (cwd === null) return null;
  const record =
    state.records[work.key] ?? freshRecord(initial, board, work, cwd);
  const lane = ctx.config.lanes[work.lane];
  const harness = harnessName(lane);
  const sessionEpoch = lane?.sessionEpoch;
  const mismatch = sessionMismatch(record, cwd, harness, sessionEpoch);
  if (mismatch) {
    transition(state, record, "paused", "failure");
    record.reason = mismatch;
    await save(ctx);
    return null;
  }
  record.harness = harness;
  if (sessionEpoch) record.sessionEpoch = sessionEpoch;
  else delete record.sessionEpoch;
  const adapter = adapters[harness];
  const runId = `${Date.now()}-${randomUUID()}`;
  const logs = join(directory, "runs", work.lane);
  const output = join(logs, `${runId}.result.json`);
  const allNotes = state.notices[work.lane] ?? [];
  const applicable = allNotes.filter((note) =>
    noteAppliesTo(note, work, coordinatorOf(ctx.config)),
  );
  const bounded = boundedNotes(applicable);
  const notes = applicable.slice(0, bounded.count);
  let invocation: ReturnType<typeof command>;
  let promptText: string;
  try {
    invocation = command(
      ctx.config,
      record,
      schema,
      output,
      piSessions(directory),
    );
    promptText = await prompt(
      work,
      ctx.config,
      bounded.encoded,
      adapter,
      board,
    );
  } catch (error) {
    transition(state, record, "paused", "failure");
    record.reason =
      `Native prompt preparation failed: ${error instanceof Error ? error.message : "inspect configuration"}`.slice(
        0,
        500,
      );
    record.finishedAt = new Date().toISOString();
    delete record.finalState;
    state.records[work.key] = record;
    await save(ctx);
    return null;
  }
  const location = gitLocation(cwd);
  const before = await progress(
    board,
    cwd,
    work,
    coordinatorOf(ctx.config),
    location,
  );
  return {
    work,
    record,
    runId,
    adapter,
    invocation,
    cwd,
    location,
    board,
    before,
    notes,
    logs,
    output,
    promptText,
    otherNotes: allNotes.filter((note) => !notes.includes(note)),
  };
}
