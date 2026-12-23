import type { State } from "../../contracts.ts";
import { validTaskId } from "../../project.ts";
import { isAdvisoryRun } from "../harness.ts";
import { cutText, detach } from "./message-window.ts";

/** The longest request text the dashboard shows, in characters. */
export const maxQuestionChars = 2000;
const maxDecisions = 100;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Control and format characters (bidi overrides, zero-width and tag characters
// included) could make the text read differently from what it says. Tab and
// newline stay, and so do the joiners some scripts need.
const hidden = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu;

export interface PendingDecision {
  lane: string;
  task: string | null;
  /** Ties the text to the exact pause the controls pin. */
  pauseId: string | null;
  /** The agent's request as plain text, or null when it gave none. */
  question: string | null;
  questionTruncated: boolean;
  /** The task was accepted meanwhile, so nothing waits for the answer. */
  accepted: boolean;
  /** The task is another agent's work now, so nothing waits here either. */
  moved: boolean;
  /** Findings of a no-tools review: answering them accepts nothing. */
  advisory?: true;
  /** That review's request is closed, so a denial does not run it again. */
  outdated?: true;
}

/**
 * What each agent waiting for an operator decision asked, from the summary its
 * paused run ended with. Agent-written, untrusted text: clients render it as
 * text only.
 */
export function pendingDecisions(
  state: State | null,
  acceptedTasks: ReadonlySet<string> = new Set(),
  moved: (lane: string, task: string) => boolean = () => false,
  /** Ids of the board's open requests; null when the board was not read. */
  openRequests: ReadonlySet<string> | null = null,
): PendingDecision[] {
  const settled = (r: { lane: string; task: string | null }) =>
    typeof r.task === "string" &&
    (acceptedTasks.has(r.task) || moved(r.lane, r.task));
  const outdated = (seen: unknown) =>
    openRequests !== null &&
    Array.isArray(seen) &&
    !seen.some(
      (event) =>
        typeof event === "string" &&
        event.startsWith("review:") &&
        openRequests.has(event.slice("review:".length)),
    );
  return (
    Object.values(state?.records ?? {})
      .filter(
        (r) =>
          r.status === "paused" &&
          r.pauseKind === "decision" &&
          typeof r.lane === "string",
      )
      // The list is bounded: what still waits for an answer comes first.
      .sort((a, b) => Number(settled(a)) - Number(settled(b)))
      .slice(0, maxDecisions)
      .map((r) => {
        const text =
          typeof r.summary === "string"
            ? r.summary.replace(hidden, "").trim()
            : "";
        // detach also replaces unpaired surrogates.
        const question = detach(cutText(text, maxQuestionChars));
        return {
          lane: r.lane.slice(0, 128),
          task:
            typeof r.task === "string" && validTaskId(r.task) ? r.task : null,
          pauseId:
            typeof r.pauseId === "string" && uuid.test(r.pauseId)
              ? r.pauseId
              : null,
          question: question || null,
          questionTruncated: question.length < text.length,
          accepted: typeof r.task === "string" && acceptedTasks.has(r.task),
          moved: typeof r.task === "string" && moved(r.lane, r.task),
          ...(isAdvisoryRun(r)
            ? {
                advisory: true as const,
                ...(outdated(r.seen) ? { outdated: true as const } : {}),
              }
            : {}),
        };
      })
  );
}
