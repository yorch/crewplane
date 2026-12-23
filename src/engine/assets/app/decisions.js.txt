// What an agent waiting for an operator decision asked. The text is written by
// the agent, so it is untrusted: the server strips control and bidirectional
// characters and bounds it, and it is only ever set as text here. It comes with
// the snapshot, so a read-only page shows it too.
import { el, link } from "./dom.js";
import { hrefFor } from "./route.js";
import { store } from "./store.js";

const decisions = () => store.data?.decisions ?? [];

/**
 * Decisions somebody still has to make; accepting the task or giving it to
 * another agent settles one.
 */
export const pendingDecisions = () =>
  decisions().filter((d) => !d.accepted && !d.moved);

/** The decision a control entry refers to, tied to the exact pause it pins. */
export const decisionFor = (lane, entry) =>
  decisions().find(
    (d) =>
      d.lane === lane &&
      d.task === (entry.task ?? null) &&
      d.pauseId === (entry.pauseId ?? null),
  );

/** Labelled request block. `id` ties it to a dialog's description. */
export function requestBlock(lane, decision, { id, onLeave, title } = {}) {
  const box = el("div", undefined, "agent-request");
  if (id) box.id = id;
  box.append(el("p", title ?? "Agent's request", "agent-request-label"));
  if (decision?.question) {
    const text = el("p", decision.question, "agent-request-text");
    const key = `request:${lane}:${decision.task ?? ""}`;
    text.dataset.scrollKey = key;
    // Long text scrolls inside its box, so the keyboard must be able to reach it.
    if (decision.question.length > 400 || /(\n.*){8}/.test(decision.question)) {
      text.tabIndex = 0;
      text.dataset.focusKey = key;
    }
    box.append(text);
    if (decision.questionTruncated)
      box.append(
        el(
          "p",
          "The request is longer than 2,000 characters and was cut here.",
          "note",
        ),
      );
    return box;
  }
  const note = el(
    "p",
    decision
      ? "The agent gave no details. "
      : "The request has not reached this page yet. ",
    "note",
  );
  const messages = link(
    hrefFor("messages", { filter: "all", agent: lane }),
    `Messages of ${lane}`,
  );
  if (onLeave) messages.addEventListener("click", onLeave);
  note.append(messages);
  box.append(note);
  return box;
}
