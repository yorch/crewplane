// Terminal commands that answer an agent, built from board data. Pure. An agent
// writes that data, so every part of a command is either a plain identifier,
// which means nothing to a shell, or text quoted by `quote`.
import { validThreadId } from "./messages-core.js";

export const plain = (value) =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);

/**
 * Text as one word of a POSIX shell: inside single quotes nothing is expanded.
 * Line breaks, tabs and invisible characters become spaces, because a terminal
 * can act on them before the shell reads the word.
 */
export const quote = (text) =>
  `'${String(text)
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .replaceAll("'", "'\\''")}'`;

/** Replies to an open question or request as its recipient, or null. */
export function answerCommand(message) {
  if (!validThreadId(message.id) || !plain(message.from) || !plain(message.to))
    return null;
  const sender = message.to === "all" ? "YOUR_AGENT_ID" : message.to;
  return `crewplane agents send --agent ${sender} --to ${message.from} --kind answer --reply-to ${message.id} --text ${quote("Your answer")}`;
}

/** Approves the decision an agent waits for, or null. */
export function resolveCommand(lane, { task, pauseId }) {
  if (!plain(lane) || !validThreadId(pauseId) || (task && !plain(task)))
    return null;
  return `crewplane resolve --lane ${lane}${task ? ` --task ${task}` : ""} --pause ${pauseId} --approve true --text ${quote("Your note")}`;
}

const REQUEST_MAX = 1000;
/**
 * Sends a review request again for the commit that was submitted, or null. Its
 * own text is repeated when all of it is known and it is short enough to check.
 */
export function resendReviewCommand(message, review) {
  if (
    !plain(message.from) ||
    !plain(review.reviewer) ||
    !plain(review.task) ||
    !/^[a-f0-9]{40}$/.test(review.submitted ?? "")
  )
    return null;
  const text = String(message.text ?? "").trim();
  // An option value may not start with two dashes.
  const repeat =
    text &&
    text.length <= REQUEST_MAX &&
    message.textTruncated !== true &&
    !text.startsWith("--");
  return `crewplane agents send --agent ${message.from} --to ${review.reviewer} --kind request --task ${review.task} --commit ${review.submitted} --text ${quote(repeat ? text : "Review this submission")}`;
}

/** Lifts a hold on one agent, or null. */
export const resumeCommand = (lane) =>
  plain(lane) ? `crewplane resume --lane ${lane}` : null;

/** Lets an agent that failed or made no progress run again, or null. */
export const retryCommand = (lane) =>
  plain(lane) ? `crewplane retry --lane ${lane}` : null;

/** The same once the operator has checked that the last run's processes ended. */
export const confirmCleanupCommand = (lane, task) =>
  plain(lane) && (!task || plain(task))
    ? `crewplane retry --lane ${lane}${task ? ` --task ${task}` : ""} --confirm-cleanup true --text ${quote("Your note")}`
    : null;

/** Ends one run, or null. */
export const cancelCommand = (lane, runId) =>
  plain(lane) && plain(runId)
    ? `crewplane cancel --lane ${lane} --run ${runId}`
    : null;
