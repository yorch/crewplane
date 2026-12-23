import { expect, it } from "vitest";
import { parseControlRequest } from "../controls.ts";
import {
  changedSince,
  errorText,
  explainOutcome,
  formProblem,
  kinds,
  plan,
  requestBody,
  supervisorWarning,
} from "./controls-core.js";

const run = "1794100000001-00000000-0000-4000-8000-000000000001";
const ctx = {
  lane: "builder",
  task: "CP-101",
  rev: 4,
  runId: run,
  sessionId: "sess_1",
  pauseId: "00000000-0000-4000-8000-000000000002",
};
const rid = "00000000-0000-4000-8000-000000000009";
const filled = { note: "because", ack: true, typed: "" };

it("builds a request the server accepts for every dialog kind", () => {
  for (const kind of kinds) {
    const p = plan(kind, ctx);
    const form = { ...filled, typed: p.confirmWord ?? "" };
    expect(formProblem(p, form), kind).toBeNull();
    const parsed = parseControlRequest(requestBody(p, form, rid), {
      lanes: ["builder"],
      generation: undefined,
      at: new Date().toISOString(),
    });
    expect(parsed.ok, `${kind}: ${JSON.stringify(parsed)}`).toBe(true);
  }
});

it("pins what the operator saw and never sends the pins of other kinds", () => {
  expect(requestBody(plan("resume", ctx), filled, rid)).toEqual({
    action: "resume",
    lane: "builder",
    expectRev: 4,
    requestId: rid,
  });
  const session = requestBody(plan("retry-new-session", ctx), filled, rid);
  expect(session).toMatchObject({ newSession: true, expectSession: "sess_1" });
  expect(session).not.toHaveProperty("expectRun");
  expect(
    requestBody(plan("retry-confirm-cleanup", ctx), filled, rid),
  ).toMatchObject({
    confirmCleanup: true,
    expectRun: run,
    expectRev: 4,
  });
  expect(requestBody(plan("cancel", ctx), filled, rid)).toEqual({
    action: "cancel",
    lane: "builder",
    run,
    requestId: rid,
  });
});

it("carries the dialog's request id on every kind, halting ones included", () => {
  for (const kind of kinds) {
    const p = plan(kind, ctx);
    expect(
      requestBody(p, { ...filled, typed: p.confirmWord ?? "" }, rid),
      kind,
    ).toHaveProperty("requestId", rid);
  }
});

it("requires the note, the acknowledgement and the typed word where the action does", () => {
  const empty = { note: "  ", ack: false, typed: "" };
  expect(formProblem(plan("nudge", ctx), empty)).toMatch(/note is required/);
  expect(formProblem(plan("resolve-deny", ctx), empty)).toMatch(
    /note is required/,
  );
  expect(formProblem(plan("retry", ctx), empty)).toBeNull();
  const cleanup = plan("retry-confirm-cleanup", ctx);
  expect(formProblem(cleanup, { ...empty, note: "ok" })).toMatch(
    /Confirm the statement/,
  );
  expect(formProblem(cleanup, { note: "ok", ack: true, typed: "" })).toBeNull();
  const cancel = plan("cancel", ctx);
  expect(formProblem(cancel, { ...empty, typed: "nope" })).toMatch(
    /Type builder/,
  );
  expect(formProblem(cancel, { ...empty, typed: "builder" })).toBeNull();
  expect(
    formProblem(plan("stop", ctx), { ...empty, typed: "stop" }),
  ).toBeNull();
  expect(
    formProblem(plan("nudge", ctx), {
      note: "x".repeat(2001),
      ack: false,
      typed: "",
    }),
  ).toMatch(/2001 of 2000 characters: 1 too many/);
});

it("restates exactly what will happen", () => {
  expect(plan("resume", ctx).effect).toContain("revision 4");
  expect(plan("cancel", ctx).effect).toContain(run);
  expect(plan("stop", ctx).destructive).toBe(true);
  expect(plan("nudge", ctx).destructive).toBe(false);
});

it("explains recorded outcomes and refusals in plain language", () => {
  expect(
    explainOutcome({ outcome: "stale", reason: "STALE_REVISION" }),
  ).toMatch(/changed after you opened this/);
  expect(
    explainOutcome({ outcome: "invalid", reason: "STALE_REVISION" }),
  ).toMatch(/Not applied: .*not applied/);
  expect(
    explainOutcome({ outcome: "refused", reason: "RUN_NOT_ACTIVE" }),
  ).toMatch(/no longer active/);
  expect(
    explainOutcome({ outcome: "refused", reason: "PROCESSES_ALIVE" }),
  ).toMatch(/still alive, so the cleanup was not confirmed/);
  expect(explainOutcome({ outcome: "invalid", reason: "HELD" })).toMatch(
    /resume it first/,
  );
  expect(explainOutcome({ outcome: "applied", reason: "HELD" })).toMatch(
    /now on hold/,
  );
  expect(explainOutcome({ outcome: "applied", reason: "weird<script>" })).toBe(
    "Applied: The supervisor applied it.",
  );
  expect(errorText(429, { code: "RATE_LIMITED" })).toMatch(/last minute/);
  expect(errorText(400, { error: "nope" })).toBe("nope");
});

it("says when an agent at its hourly limit can start after a retry", () => {
  const retry = { outcome: "applied", reason: "RETRY" };
  expect(explainOutcome(retry, "10:42")).toContain(
    "starts no earlier than 10:42",
  );
  expect(explainOutcome(retry)).not.toContain("this hour");
  expect(
    explainOutcome({ outcome: "applied", reason: "HELD" }, "10:42"),
  ).not.toContain("10:42");
  expect(
    explainOutcome({ outcome: "stale", reason: "RETRY" }, "10:42"),
  ).not.toContain("10:42");
});

it("warns only about commands that a restart would refuse", () => {
  for (const state of ["stopped", "not-started"])
    expect(supervisorWarning("nudge", state)).toContain("crewplane start");
  expect(supervisorWarning("resolve-approve", "stale")).toContain(
    "crewplane status",
  );
  for (const kind of ["pause", "cancel"])
    expect(supervisorWarning(kind, "stopped")).toBeNull();
  for (const state of ["running", "draining", undefined])
    expect(supervisorWarning("nudge", state)).toBeNull();
});

it("says what approving and denying a no-tools review does", () => {
  const advisory = { ...ctx, advisory: true };
  expect(plan("resolve-approve", advisory).effect).toContain(
    "is not run again",
  );
  expect(plan("resolve-deny", advisory).effect).toContain("once more");
  expect(plan("resolve-approve", ctx).effect).toContain("it resumes");
  expect(requestBody(plan("resolve-approve", advisory), filled, rid)).toEqual(
    requestBody(plan("resolve-approve", ctx), filled, rid),
  );
});

it("says that review findings are no acceptance and what an answer does", () => {
  const advisory = { ...ctx, advisory: true };
  const take = plan("resolve-approve", advisory);
  expect(take.verb).toBe("Take over findings");
  expect(take.effect).toContain("This does not accept CP-101.");
  expect(take.effect).toContain("only your note, not the findings");
  expect(take.noteHelp).toMatch(/^The coordinator gets the note/);
  expect(plan("resolve-deny", advisory).verb).toBe("Review again");
  const outdated = { ...advisory, outdated: true };
  const keep = plan("resolve-deny", outdated);
  expect(keep.verb).toBe("Keep note for next review");
  expect(keep.effect).toContain("it is not run again");
  expect(keep.effect).not.toContain("once more");
  expect(plan("resolve-approve", ctx).verb).toBe("Approve");
});

it("does not claim that a note is kept when it is not", () => {
  for (const kind of kinds) {
    const p = plan(kind, ctx);
    expect(`${p.effect} ${p.noteHelp}`, kind).not.toMatch(/note is recorded/i);
    if (kind !== "retry-new-session" && !kind.startsWith("resolve-"))
      expect(p.noteHelp, kind).toContain("does not keep it after that");
  }
});

it("says where the note of an answer is kept, and not to put secrets in it", () => {
  for (const kind of ["resolve-approve", "resolve-deny"]) {
    const { noteHelp } = plan(kind, ctx);
    expect(noteHelp).toContain("kept in a private file on this computer");
    expect(noteHelp).toContain("Do not put secrets in the note.");
  }
});

it("says that a closed decision reached nobody", () => {
  const p = plan("resolve-deny", ctx);
  expect(changedSince(p, ctx, true)).toContain("This decision is closed");
  expect(changedSince(p, ctx)).toBeNull();
  expect(changedSince(plan("nudge", ctx), ctx, true)).toBeNull();
  expect(
    explainOutcome({ outcome: "refused", reason: "DECISION_CLOSED" }),
  ).toContain("Your note was not sent to anyone");
});
