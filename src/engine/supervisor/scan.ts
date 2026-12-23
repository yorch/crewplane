import type { State } from "../../contracts.ts";
import { coordinatorOf } from "../../project.ts";
import {
  evaluateOrchestration,
  type SchedulingError,
} from "../orchestration.ts";
import type { Board, Supervisor } from "./context.ts";
import { causeOf } from "./git.ts";
import { type LaunchPad, launch } from "./launch.ts";
import { keepNotes, undeliverable } from "./notes.ts";
import { compactHistory, save } from "./state.ts";

/** The task that has been reported ready the longest without any run on it. */
function oldestReady(board: Board, state: State) {
  let oldest: { task: string; at: number } | null = null;
  for (const t of board.tasks) {
    if (!t.live || t.live.accepted || t.live.status?.state !== "ready")
      continue;
    const readyAt = Date.parse(t.live.status.at ?? "");
    if (!Number.isFinite(readyAt)) continue;
    const at = Math.max(
      readyAt,
      ...Object.values(state.records)
        .filter((r) => r.task === t.id)
        .flatMap((r) => [r.startedAt, r.finishedAt])
        .filter((v): v is string => !!v)
        .map(Date.parse)
        .filter(Number.isFinite),
    );
    if (!oldest || at < oldest.at) oldest = { task: t.id, at };
  }
  return oldest;
}

/** Drops the notes no run can deliver any more, and says so. */
function dropUndeliverable({ config, state }: Supervisor, board: Board) {
  for (const [lane, notes] of Object.entries(state.notices)) {
    const kept = (notes ?? []).filter(
      (note) => !undeliverable(note, lane, board, config),
    );
    if (!notes || kept.length === notes.length) continue;
    console.error(
      `Dropped ${notes.length - kept.length} operator note(s) for ${lane}: the task was accepted or reassigned before a run could deliver them`,
    );
    keepNotes(state, lane, kept);
  }
}

/** What waits for a person or the coordinator; the watchdog reads it. */
function attention(
  { config, state }: Supervisor,
  board: Board,
  evaluation: ReturnType<typeof evaluateOrchestration>,
): NonNullable<State["attention"]> {
  const pendingTimes = board.unanswered
    .filter((m) => m.to === coordinatorOf(config))
    .map((m) => Date.parse(m.at))
    .filter(Number.isFinite);
  const queuedAt = state.noticeQueuedAt?.[coordinatorOf(config)];
  if (queuedAt) pendingTimes.push(Date.parse(queuedAt));
  const planningIdle =
    !!evaluation.planning &&
    !board.tasks.some((t) => t.live && !t.live.accepted) &&
    !state.held.includes(coordinatorOf(config)) &&
    !!config.lanes[coordinatorOf(config)]?.enabled;
  const ready = oldestReady(board, state);
  return {
    oldestUnhandledAt: pendingTimes.length ? Math.min(...pendingTimes) : null,
    planningSince: planningIdle
      ? (state.attention?.planningSince ?? Date.now())
      : null,
    backlog: evaluation.planning?.taskIds.length ?? 0,
    oldestReadyAt: ready?.at ?? null,
    ...(ready ? { oldestReadyTask: ready.task } : {}),
  };
}

/**
 * Reads the board, publishes the schedule and starts the work it selects. Not
 * complete when the board or the schedule was unusable: then the state says so
 * and nothing was started.
 */
export async function scan(
  ctx: Supervisor,
  pad: LaunchPad,
  boardProblem: string,
): Promise<{ complete: boolean; boardProblem: string }> {
  const { children, readBoard, signal, state } = ctx;
  let board: Board;
  try {
    board = await readBoard(ctx.config.root);
  } catch (error) {
    // Never let a stale queue read as current: withhold it and record why.
    // A damaged record comes with its path and what to do about it.
    const detail = causeOf(error, 1200);
    delete state.queue;
    state.planning = null;
    state.schedulingError = {
      code: "BOARD_UNREADABLE",
      at: new Date().toISOString(),
      detail,
    };
    if (detail !== boardProblem)
      console.error(
        `Board unavailable; retrying without launching lanes: ${detail}`,
      );
    ctx.rescan = true;
    await save(ctx);
    return { complete: false, boardProblem: detail };
  }
  compactHistory(
    state,
    new Set(
      board.tasks.filter((t) => t.live && !t.live.accepted).map((t) => t.id),
    ),
  );
  dropUndeliverable(ctx, board);
  let evaluation: ReturnType<typeof evaluateOrchestration>;
  try {
    evaluation = evaluateOrchestration(board, state, ctx.config);
  } catch (error) {
    // Never let a stale queue read as current: withhold it and record why.
    delete state.queue;
    state.planning = null;
    const failure: SchedulingError = {
      code: (error as Error).message.slice(0, 100),
      at: new Date().toISOString(),
    };
    state.schedulingError = failure;
    console.error(
      `Scheduling evaluation failed (${failure.code}); retrying without launching lanes`,
    );
    await save(ctx);
    return { complete: false, boardProblem: "" };
  }
  state.queue = evaluation.queue;
  state.planning = evaluation.planning;
  state.schedulingError = evaluation.invalidSchedulingTaskIds.length
    ? {
        code: "INVALID_TASK_SCHEDULING",
        taskIds: evaluation.invalidSchedulingTaskIds.slice(0, 20),
        at: new Date().toISOString(),
      }
    : null;
  if (evaluation.invalidSchedulingTaskIds.length)
    console.error(
      `Task(s) not scheduled because their scheduling metadata or reported status is invalid; the others continue: ${evaluation.invalidSchedulingTaskIds.slice(0, 20).join(", ")}`,
    );
  state.attention = attention(ctx, board, evaluation);
  for (const work of state.instanceHeld ? [] : evaluation.work) {
    if (signal.aborted) break;
    if (children.size >= ctx.config.maxParallel) break;
    if ([...children.keys()].some((k) => state.records[k]?.lane === work.lane))
      continue;
    if (!(await launch(ctx, pad, board, work))) break;
  }
  return { complete: true, boardProblem: "" };
}
