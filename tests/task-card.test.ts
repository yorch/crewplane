import { expect, it } from "vitest";
import { parseTask } from "../src/engine/read-model.ts";
import {
  cardCancelled,
  cardFinished,
  cardOwner,
  cardStatus,
} from "../src/task-card.ts";

it.each([
  "Done",
  "complete",
  "Completed.",
  "closed",
  "accepted",
  "merged",
  "reviewed/integrated",
])("treats Status: %s as finished on every surface", (status) => {
  const card = `# T1\nOwner: builder.\nStatus: ${status}\n`;
  expect(cardFinished(card)).toBe(true);
  expect(cardCancelled(card)).toBe(false);
  expect(parseTask("T1", card).state).toBe("completed");
});

it.each(["cancelled", "Canceled", "abandoned"])(
  "treats Status: %s as finished, but not as completed work",
  (status) => {
    const card = `# T1\nOwner: builder.\nStatus: ${status}\n`;
    expect(cardFinished(card)).toBe(true);
    expect(cardCancelled(card)).toBe(true);
    expect(parseTask("T1", card).state).toBe("cancelled");
  },
);

it.each([
  "# T1\nStatus: queued\n",
  "# T1\nStatus: not done\n",
  "# T1\nStatus:\nDone when the tests pass\n",
  "# T1\nGoal: show HTTP Status: complete codes\nStatus: queued\n",
  "# T1\nGoal: show HTTP Status: complete codes\n",
  "# T1\nOwner: builder. Goal: show HTTP Status: complete codes\n",
  "# T1\nOwner: builder\n",
])("does not call an open card finished: %j", (card) => {
  expect(cardFinished(card)).toBe(false);
  expect(parseTask("T1", card).state).toBe("todo");
});

it("reads the header fields of a one-line card", () => {
  const card =
    "# T1\n\nOwner: captain, with help. Phase: 0. Status: complete; baseline only\n";
  expect(cardOwner(card)).toBe("captain");
  expect(cardStatus(card)).toBe("complete; baseline only");
  expect(cardFinished("- Status: Done\n")).toBe(true);
});

it.each([
  ["Owner:alice\n", "alice"],
  ["Owner lane: alice.\n", "alice"],
  ["Supersedes previous Owner: bob\nOwner: alice\n", "alice"],
  ["Owner: alice. Previously blocked. Owner: bob\n", "alice"],
  ["The previous Owner: bob left\n", null],
])("reads one owner from %j", (body, owner) => {
  expect(cardOwner(`# T1\n${body}`)).toBe(owner);
  expect(parseTask("T1", `# T1\n${body}`).owner).toBe(owner ?? "—");
});
