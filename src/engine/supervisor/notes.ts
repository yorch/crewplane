import type { Config, Lane, RecordState, State } from "../../contracts.ts";
import { coordinatorOf, reviewersOf } from "../../project.ts";
import { maxNotes, noteTask } from "../control-policy.ts";
import { isWatchdogNote } from "../watchdog/policy.ts";
import type { Board } from "./context.ts";

/** The watchdog's own note is no sign that someone answered or steered. */
export const fromOperator = (note: string) => !isWatchdogNote(note);

/** Sets the notes that wait for a lane. */
export const keepNotes = (state: State, lane: Lane, notes: string[]) => {
  if (notes.length) state.notices[lane] = notes;
  else delete state.notices[lane];
  // The age feeds the watchdog's stall check, which must not see its own note.
  if (state.noticeQueuedAt && !notes.some(fromOperator))
    delete state.noticeQueuedAt[lane];
};

/** Keeps the newest notes that may wait for a lane; a dropped one is logged. */
export const boundNotes = (state: State, lane: Lane, all: string[]) => {
  // One waiting watchdog note about a problem says as much as several.
  const notes = all.filter(
    (note, i) => fromOperator(note) || all.indexOf(note) === i,
  );
  const excess = notes.length - maxNotes;
  if (excess > 0)
    console.error(
      `Dropped the ${excess} oldest waiting operator note(s) for ${lane}: at most ${maxNotes} can wait`,
    );
  keepNotes(state, lane, notes.slice(-maxNotes));
};

/**
 * Puts back what a run that did not complete was given, as its messages stay
 * unseen: the next run must still read an answer or a denial.
 */
export const returnNotes = (state: State, record: RecordState) => {
  const notes = record.deliveredNotes;
  if (!notes) return;
  delete record.deliveredNotes;
  const since = record.startedAt ?? new Date().toISOString();
  state.noticeQueuedAt ??= {};
  const queued = state.noticeQueuedAt[record.lane];
  state.noticeQueuedAt[record.lane] = queued && queued < since ? queued : since;
  boundNotes(state, record.lane, [
    ...notes,
    ...(state.notices[record.lane] ?? []),
  ]);
};

/**
 * A note for a task its lane can no longer run: accepted, or now owned by
 * another implementer. A task that is not assigned yet keeps its notes.
 */
export function undeliverable(
  note: string,
  lane: Lane,
  board: Board,
  config: Config,
) {
  const id = noteTask(note);
  if (id === null || lane === coordinatorOf(config)) return false;
  const live = board.tasks.find((task) => task.id === id)?.live;
  if (!live) return false;
  return (
    !!live.accepted ||
    (!reviewersOf(config).includes(lane) && live.assignment.owner !== lane)
  );
}
