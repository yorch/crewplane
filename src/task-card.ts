/**
 * Header fields of a committed task card, read the same way everywhere (the
 * board, assignment and setup). A field starts its line, or follows another
 * header field on it (`Owner: builder. Status: complete.`), so prose that
 * merely mentions "Status:" or "Owner:" is never a field. The first one wins.
 */
const field = (name: string, value: string) =>
  new RegExp(
    `^[ \\t]*(?:[-*][ \\t]+)?(?:(?:Owner(?: lane)?|Phase|Status):[^\\n]*?[.;,|][ \\t]+)??${name}:[ \\t]*${value}`,
    "m",
  );
const ownerField = field("Owner(?: lane)?", "([A-Za-z][A-Za-z0-9_-]{0,63})\\b");
const statusField = field("Status", "([^\\n]*)");
const finished =
  /^(?:done|completed?|closed|cancell?ed|abandoned|accepted|merged|reviewed\/integrated)\b/i;

/** The owner a card names, or null. */
export const cardOwner = (markdown: string): string | null =>
  markdown.match(ownerField)?.[1] ?? null;

/** The card's own status text, or null when it has none. */
export const cardStatus = (markdown: string): string | null =>
  markdown.match(statusField)?.[1]?.trim() || null;

/** Whether the card says its work was dropped: finished, but not completed. */
export const cardCancelled = (markdown: string): boolean =>
  /^(?:cancell?ed|abandoned)\b/i.test(cardStatus(markdown) ?? "");

/** Whether the card itself says that no work is left (documented in docs/USAGE.md). */
export const cardFinished = (markdown: string): boolean =>
  finished.test(cardStatus(markdown) ?? "");
