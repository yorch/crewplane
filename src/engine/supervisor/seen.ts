import type { RecordState, Work } from "../../contracts.ts";
import type { Board } from "./context.ts";

/** A completed turn has read what it was given: messages, events and notes. */
export function markSeen(record: RecordState, work: Work, board: Board) {
  const delivered = board.messages.filter((m) =>
    work.events.includes(`message:${m.id}`),
  );
  const cursor = messageCursor(delivered);
  if (
    cursor.seenMessagesThrough &&
    (!record.seenMessagesThrough ||
      cursor.seenMessagesThrough >= record.seenMessagesThrough)
  ) {
    record.seenMessagesAtBoundary =
      cursor.seenMessagesThrough === record.seenMessagesThrough
        ? [
            ...new Set([
              ...(record.seenMessagesAtBoundary ?? []),
              ...cursor.seenMessagesAtBoundary,
            ]),
          ]
        : cursor.seenMessagesAtBoundary;
    record.seenMessagesThrough = cursor.seenMessagesThrough;
  }
  record.seen = [...new Set([...record.seen, ...work.events])].filter(
    (event) => !event.startsWith("message:") && work.events.includes(event),
  );
  delete record.deliveredNotes;
}

/** The newest messages of a delivery: older ones count as seen as well. */
export function messageCursor(messages: Array<{ id: string; at: string }>) {
  const through =
    messages
      .map((m) => m.at)
      .sort()
      .at(-1) ?? "";
  return {
    ...(through ? { seenMessagesThrough: through } : {}),
    seenMessagesAtBoundary: messages
      .filter((m) => m.at === through)
      .map((m) => m.id),
  };
}
