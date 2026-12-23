import { expect, it } from "vitest";
import type { State } from "../../contracts.ts";
import { reviewRequests } from "./task-reviews.ts";

const a = "a".repeat(40);
const b = "b".repeat(40);
const request = (id: string, reviewCommit: string, extra: object = {}) => ({
  ...{ id, from: "coordinator", to: "reviewer", kind: "request", task: "T1" },
  ...{ at: `2026-01-01T00:00:0${id.slice(-1)}.000Z`, text: "Review it" },
  reviewCommit,
  ...extra,
});
const states = (
  live: object | null,
  messages: ReturnType<typeof request>[],
  records: object = {},
) =>
  Object.fromEntries(
    Object.entries(
      reviewRequests(
        {
          tasks: [{ id: "T1", live }],
          messages,
          unanswered: messages,
        } as never,
        { records } as unknown as State,
        null,
      ),
    ).map(([id, entry]) => [id, entry.state]),
  );
const ready = (commit: string) => ({ status: { state: "ready", commit } });

it("names a request that will not start, and one that a later one replaced", () => {
  expect(states(ready(a), [request("m1", a)])).toEqual({});
  expect(states(ready(b), [request("m1", a)])).toEqual({ m1: "wrong-commit" });
  expect(states(ready(b), [request("m1", a), request("m2", b)])).toEqual({
    m1: "replaced",
  });
  expect(states({ status: null }, [request("m1", a)])).toEqual({
    m1: "no-submission",
  });
  expect(
    states({ accepted: { sourceCommit: a } }, [
      request("m1", a),
      request("m2", b),
    ]),
  ).toEqual({ m2: "wrong-commit" });
});

it("leaves questions and requests to other agents alone", () => {
  expect(
    states(ready(b), [
      request("m1", a, { to: "builder" }),
      request("m2", a, { from: "builder" }),
      request("m3", a, { kind: "question" }),
    ]),
  ).toEqual({});
});

it("names a request whose findings the operator took over", () => {
  const record = {
    ...{ lane: "reviewer", task: "T1", status: "idle", harness: "pi" },
    ...{ runId: "r1", takenOver: { requestId: "m1", runId: "r1" } },
  };
  expect(
    states(ready(a), [request("m1", a), request("m2", a)], { r: record }),
  ).toEqual({ m1: "taken-over" });
});
