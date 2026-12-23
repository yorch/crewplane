import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import {
  answerCommand,
  cancelCommand,
  confirmCleanupCommand,
  quote,
  resendReviewCommand,
  resolveCommand,
  resumeCommand,
  retryCommand,
} from "./answer-core.js";

const id = "00000000-0000-4000-8000-0000000000a1";

it("writes a complete reply and a complete approval", () => {
  expect(answerCommand({ id, from: "worker", to: "coordinator" })).toBe(
    `crewplane agents send --agent coordinator --to worker --kind answer --reply-to ${id} --text 'Your answer'`,
  );
  expect(answerCommand({ id, from: "worker", to: "all" })).toContain(
    "--agent YOUR_AGENT_ID --to worker",
  );
  expect(resolveCommand("worker", { task: "T1", pauseId: id })).toBe(
    `crewplane resolve --lane worker --task T1 --pause ${id} --approve true --text 'Your note'`,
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

it("names one agent and one run, and nothing a shell could act on", () => {
  const run = "1794100000001-00000000-0000-4000-8000-000000000001";
  expect(cancelCommand("worker", run)).toBe(
    `crewplane cancel --lane worker --run ${run}`,
  );
  expect(confirmCleanupCommand("worker", null)).toBe(
    "crewplane retry --lane worker --confirm-cleanup true --text 'Your note'",
  );
  for (const bad of ["a b", "$(id)", "--all", "", null, undefined]) {
    expect(cancelCommand(bad, run)).toBeNull();
    expect(retryCommand(bad)).toBeNull();
    expect(resumeCommand(bad)).toBeNull();
    expect(confirmCleanupCommand(bad, "T1")).toBeNull();
  }
  expect(cancelCommand("worker", null)).toBeNull();
  expect(confirmCleanupCommand("worker", "T1; id")).toBeNull();
});

const words = (command: string) =>
  execFileSync("/bin/sh", ["-c", `printf '%s\\n' ${command}`], {
    encoding: "utf8",
  })
    .split("\n")
    .slice(0, -1);

it("quotes any text as one word that a POSIX shell takes literally", () => {
  for (const [text, word] of [
    ["it's $(id) `id` $HOME !! \\", "it's $(id) `id` $HOME !! \\"],
    ["'; touch /nope; '", "'; touch /nope; '"],
    ['say "hi" & exit', 'say "hi" & exit'],
    ["two\nlines\r\n\tand a tab", "two lines and a tab"],
    ["a\u001b[201~b\u202Ec", "a [201~b c"],
    ["", ""],
  ] as const)
    expect(words(quote(text)), text).toEqual([word]);
});

const a = "a".repeat(40);
const review = { reviewer: "pi", task: "T1", submitted: a };
it("sends a review request again with its own text, or a placeholder", () => {
  expect(
    words(
      resendReviewCommand(
        { from: "lead", text: "Don't skip\n`tests`" },
        review,
      ) ?? "",
    ),
  ).toEqual([
    ...["crewplane", "agents", "send", "--agent", "lead", "--to", "pi"],
    ...["--kind", "request", "--task", "T1", "--commit", a, "--text"],
    "Don't skip `tests`",
  ]);
  for (const message of [
    { from: "lead", text: "cut", textTruncated: true },
    { from: "lead", text: "x".repeat(1001) },
    { from: "lead", text: "--commit other" },
    { from: "lead", text: null },
  ])
    expect(resendReviewCommand(message, review)).toMatch(
      / --text 'Review this submission'$/,
    );
  for (const bad of ["a;b", "", null])
    expect(resendReviewCommand({ from: bad, text: "x" }, review)).toBeNull();
  expect(
    resendReviewCommand({ from: "lead" }, { ...review, submitted: "HEAD" }),
  ).toBeNull();
});
