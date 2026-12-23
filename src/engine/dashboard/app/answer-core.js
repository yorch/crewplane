// Terminal commands that answer an agent, built from board data. Pure. An agent
// writes that data, so a command is offered only when every part of it is a
// plain identifier: nothing in it can then mean something to a shell.
import { validThreadId } from "./messages-core.js";

const plain = (value) =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);

/** Replies to an open question or request as its recipient, or null. */
export function answerCommand(message) {
  if (!validThreadId(message.id) || !plain(message.from) || !plain(message.to))
    return null;
  const sender = message.to === "all" ? "YOUR_AGENT_ID" : message.to;
  return `crewplane agents send --agent ${sender} --to ${message.from} --kind answer --reply-to ${message.id} --text "Your answer"`;
}

/** Approves the decision an agent waits for, or null. */
export function resolveCommand(lane, { task, pauseId }) {
  if (!plain(lane) || !validThreadId(pauseId) || (task && !plain(task)))
    return null;
  return `crewplane resolve --lane ${lane}${task ? ` --task ${task}` : ""} --pause ${pauseId} --approve true --text "Your note"`;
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
    ? `crewplane retry --lane ${lane}${task ? ` --task ${task}` : ""} --confirm-cleanup true --text "Your note"`
    : null;

/** Ends one run, or null. */
export const cancelCommand = (lane, runId) =>
  plain(lane) && plain(runId)
    ? `crewplane cancel --lane ${lane} --run ${runId}`
    : null;
