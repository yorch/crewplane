import { expect, it } from "vitest";
import { answerCommand, resolveCommand } from "./answer-core.js";

const id = "00000000-0000-4000-8000-0000000000a1";

it("writes a complete reply and a complete approval", () => {
  expect(answerCommand({ id, from: "worker", to: "coordinator" })).toBe(
    `crewplane agents send --agent coordinator --to worker --kind answer --reply-to ${id} --text "Your answer"`,
  );
  expect(answerCommand({ id, from: "worker", to: "all" })).toContain(
    "--agent YOUR_AGENT_ID --to worker",
  );
  expect(resolveCommand("worker", { task: "T1", pauseId: id })).toBe(
    `crewplane resolve --lane worker --task T1 --pause ${id} --approve true --text "Your note"`,
  );
  expect(resolveCommand("worker", { task: null, pauseId: id })).not.toContain(
    "--task",
  );
});

it("offers no command when a part of it could mean something to a shell", () => {
  for (const bad of [
    "a; rm -rf ~",
    "$(id)",
    "`id`",
    "a b",
    'a"b',
    "a\nb",
    "--all",
    "",
    null,
    undefined,
  ]) {
    expect(answerCommand({ id, from: bad, to: "coordinator" })).toBeNull();
    expect(answerCommand({ id, from: "worker", to: bad })).toBeNull();
    expect(answerCommand({ id: bad, from: "worker", to: "all" })).toBeNull();
    expect(resolveCommand(bad, { task: "T1", pauseId: id })).toBeNull();
    expect(resolveCommand("worker", { task: "T1", pauseId: bad })).toBeNull();
    if (bad) expect(resolveCommand("w", { task: bad, pauseId: id })).toBeNull();
  }
});
