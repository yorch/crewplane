import { expect, it } from "vitest";
import type { State } from "../../contracts.ts";
import { pendingDecisions } from "./decisions.ts";
import { movedAway } from "./headless.ts";

const pauseId = "00000000-0000-4000-8000-0000000000d1";
const state = (record: object) =>
  ({
    records: {
      "a:CP-1": {
        lane: "a",
        task: "CP-1",
        status: "paused",
        pauseKind: "decision",
        pauseId,
        ...record,
      },
    },
  }) as unknown as State;
const question = (summary: unknown) => pendingDecisions(state({ summary }))[0];

it("returns the request of agents paused for a decision, and only those", () => {
  expect(pendingDecisions(state({ summary: "May I?" }))).toEqual([
    {
      lane: "a",
      task: "CP-1",
      pauseId,
      question: "May I?",
      questionTruncated: false,
      accepted: false,
      moved: false,
    },
  ]);
  expect(
    pendingDecisions(
      state({ summary: "May I?" }),
      new Set(),
      movedAway(null, new Map([["CP-1", "b"]])),
    )[0],
  ).toMatchObject({ accepted: false, moved: true });
  expect(
    pendingDecisions(state({ summary: "May I?" }), new Set(["CP-1"]))[0],
  ).toMatchObject({ question: "May I?", accepted: true });
  for (const other of [
    { pauseKind: "failure" },
    { pauseKind: "operator" },
    { status: "running" },
    { lane: 7 },
  ])
    expect(pendingDecisions(state({ summary: "private", ...other }))).toEqual(
      [],
    );
  expect(pendingDecisions(null)).toEqual([]);
});

it("strips what could disguise the text and keeps line breaks", () => {
  expect(
    question("a\u0000b\u001b[0m\u009f\r\n\u202Ec\u2066d\u200B\u{E0041}\u2028 é")
      ?.question,
  ).toBe("ab[0m\ncd é");
  // Joiners shape real words and emoji.
  expect(question("\u{1F469}\u200D\u{1F680}")?.question).toBe(
    "\u{1F469}\u200D\u{1F680}",
  );
  expect(question("x\ud800y")?.question).toBe("x\ufffdy");
});

it("caps the text at 2,000 characters and says when it was cut", () => {
  expect(question("x".repeat(2000))).toMatchObject({
    question: "x".repeat(2000),
    questionTruncated: false,
  });
  expect(question("x".repeat(2001))).toMatchObject({
    question: "x".repeat(2000),
    questionTruncated: true,
  });
});

it("reports a missing, empty or malformed request as none", () => {
  for (const summary of [undefined, "", " \n\u202E", 5, { a: 1 }])
    expect(question(summary)?.question).toBeNull();
});

it("marks review findings, and those whose request is closed", () => {
  const seen = ["review:message-1"];
  const of = (record: object, open: ReadonlySet<string> | null) =>
    pendingDecisions(state(record), new Set(), () => false, open)[0];
  expect(of({ harness: "codex", seen }, new Set())).not.toHaveProperty(
    "advisory",
  );
  const waiting = of({ harness: "pi", seen }, new Set(["message-1"]));
  expect(waiting?.advisory).toBe(true);
  expect(waiting).not.toHaveProperty("outdated");
  expect(of({ harness: "pi", seen }, new Set(["message-2"]))).toMatchObject({
    advisory: true,
    outdated: true,
  });
  // A board that was not read says nothing about it.
  expect(of({ harness: "pi", seen }, null)).not.toHaveProperty("outdated");
});

it("keeps what waits for an answer when old decisions fill the list", () => {
  const old = Array.from({ length: 150 }, (_, n) => [
    `a:OLD-${n}`,
    { lane: "a", task: `OLD-${n}`, status: "paused", pauseKind: "decision" },
  ]);
  const waiting = {
    lane: "a",
    task: "NOW",
    status: "paused",
    pauseKind: "decision",
    pauseId,
  };
  const found = pendingDecisions(
    {
      records: { ...Object.fromEntries(old), "a:NOW": waiting },
    } as unknown as State,
    new Set(old.map(([, r]) => (r as { task: string }).task)),
  );
  expect(found).toHaveLength(100);
  expect(found[0]?.task).toBe("NOW");
});
