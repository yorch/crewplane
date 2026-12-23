import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  accept,
  assign,
  claim,
  claimSecond,
  cli,
  fixture,
  git,
  ok,
  ready,
  revisionRequest,
  scope,
  second,
  working,
} from "../../tests/support/agents.ts";
import { controlDirectory } from "../control.ts";

it("refuses claims and revisions while a different native task is running", async () => {
  await fixture(({ root, b, b2 }) => {
    assign(root);
    scope(root, "P1-01", ["first"]);
    scope(root, "P1-02", ["second"]);
    ok(b, ...claim);
    ok(b, ...ready);
    expect(second(root).code).toBe(0);
    const directory = controlDirectory(realpathSync(root));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const state = join(directory, "state.json");
    writeFileSync(
      state,
      JSON.stringify({
        records: {
          original: {
            lane: "B",
            task: "P1-01",
            cwd: b,
            status: "running",
          },
        },
      }),
    );
    expect(cli(b2, ...claimSecond).error).toContain("running native record");
    writeFileSync(
      state,
      JSON.stringify({
        records: {
          next: {
            lane: "B",
            task: "P1-02",
            cwd: b2,
            status: "running",
          },
        },
      }),
    );
    ok(b2, ...claimSecond);
    expect(cli(b, ...working).error).toContain("running native record");
  });
});

it("does not require pipeline scope for accepted tasks or ordinary ancestor assignments", async () => {
  await fixture(({ root, b, b2 }) => {
    assign(root);
    ok(b, ...claim);
    ok(b, ...ready);
    ok(root, ...accept);
    const ancestor = git(root, "rev-parse", "HEAD");
    writeFileSync(join(root, "coordinator.txt"), "Synthetic approved update\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "chore(test): advance approved baseline");
    expect(second(root, ancestor).code).toBe(0);
    expect(cli(b, ...claimSecond).error).toContain("Worktree already claimed");
    ok(b2, ...claimSecond);
  });
});

it.each(["assigned", "claimed", "working", "native-running"])(
  "preserves a frozen tip against blocked and replacement-ready transitions with another task %s",
  async (state) => {
    await fixture(({ root, b, b2 }) => {
      assign(root);
      scope(root, "P1-01", ["first"]);
      scope(root, "P1-02", ["second"]);
      ok(b, ...claim);
      ok(b, ...ready);
      const frozen = ok(root, "board").tasks[0];
      expect(second(root).code).toBe(0);
      if (state !== "assigned") ok(b2, ...claimSecond);
      if (state === "working") {
        ok(
          b2,
          "status",
          "--agent",
          "B",
          "--task",
          "P1-02",
          "--state",
          "working",
          "--text",
          "Synthetic active task",
        );
      }
      if (state === "native-running") {
        // coordinator frozen newer submission can still have a native turn running.
        ok(b2, ...ready.map((value) => (value === "P1-01" ? "P1-02" : value)));
        const directory = controlDirectory(realpathSync(root));
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(directory, "state.json"),
          JSON.stringify({
            records: {
              next: { lane: "B", task: "P1-02", cwd: b2, status: "running" },
            },
          }),
        );
      }
      // Same-tip annotation is harmless even while another task executes.
      ok(b, ...ready);
      const annotated = ok(root, "board").tasks[0];
      expect(annotated.claim).toEqual(frozen.claim);
      expect(annotated.status.commit).toBe(frozen.status.commit);
      expect(
        cli(
          b,
          "status",
          "--agent",
          "B",
          "--task",
          "P1-01",
          "--state",
          "blocked",
          "--text",
          "Attempt to erase frozen submission",
        ).code,
      ).toBe(1);
      writeFileSync(join(b, "revision.txt"), "Synthetic replacement tip\n");
      git(b, "add", ".");
      git(b, "commit", "-qm", "fix(test): prepare synthetic revision");
      expect(cli(b, ...ready).code).toBe(1);
      expect(ok(root, "board").tasks[0]).toEqual(annotated);
      if (state === "working") {
        // The current owning task can finish while the older task stays frozen.
        ok(b2, ...ready.map((value) => (value === "P1-01" ? "P1-02" : value)));
        // Even after that checkpoint, changing a frozen tip requires working first.
        expect(cli(b, ...ready).error).toContain(
          "explicit working revision transition",
        );
        expect(
          cli(
            b,
            "status",
            "--agent",
            "B",
            "--task",
            "P1-01",
            "--state",
            "blocked",
            "--text",
            "Missing revision transition",
          ).error,
        ).toContain("explicit working revision transition");
        revisionRequest(root);
        ok(b, ...working);
        ok(
          b,
          "status",
          "--agent",
          "B",
          "--task",
          "P1-01",
          "--state",
          "blocked",
          "--text",
          "Ordinary active-task blocker",
        );
        ok(b, ...working);
        expect(ok(b, ...ready).commit).toBe(git(b, "rev-parse", "HEAD"));
      }
    });
  },
);

it("requires an outstanding task-specific coordinator request to unfreeze an author submission", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    ok(b, ...ready);
    const frozen = ok(root, "board").tasks[0];
    expect(cli(b, ...working).error).toContain(
      "outstanding coordinator revision request",
    );
    expect(
      cli(
        b,
        "checkpoint",
        "--agent",
        "B",
        "--task",
        "P1-01",
        "--text",
        "Cannot checkpoint frozen work",
      ).code,
    ).toBe(1);
    expect(
      cli(
        root,
        "send",
        "--agent",
        "coordinator",
        "--to",
        "B",
        "--kind",
        "request",
        "--task",
        "P1-02",
        "--text",
        "Unassigned request",
      ).code,
    ).toBe(1);
    expect(cli(b, ...working).code).toBe(1);
    const request = revisionRequest(root);
    ok(
      b,
      "send",
      "--agent",
      "B",
      "--to",
      "coordinator",
      "--kind",
      "answer",
      "--reply-to",
      request.id,
      "--text",
      "Request was withdrawn before execution",
    );
    expect(cli(b, ...working).code).toBe(1);
    expect(ok(root, "board").tasks[0]).toEqual(frozen);
    revisionRequest(root);
    ok(b, ...working);
    expect(ok(root, "board").tasks[0].status.state).toBe("working");
  });
});

it("allows an authorized revision before an unclaimed assignment but not a claimed or unsafe blocked task", async () => {
  await fixture(({ root, b, b2 }) => {
    assign(root);
    scope(root, "P1-01", ["first"]);
    scope(root, "P1-02", ["second"]);
    ok(b, ...claim);
    ok(b, ...ready);
    expect(second(root).code).toBe(0);
    revisionRequest(root);
    ok(b, ...working);
    expect(cli(b2, ...claimSecond).error).toContain(
      "already has active task P1-01",
    );
    ok(b, ...ready);
    ok(b2, ...claimSecond);
    expect(cli(b, ...working).error).toContain("already has active task P1-02");
    ok(
      b2,
      "status",
      "--agent",
      "B",
      "--task",
      "P1-02",
      "--state",
      "blocked",
      "--text",
      "Uncheckpointed blocker",
    );
    expect(cli(b, ...working).error).toContain("already has active task P1-02");
  });
});

it("checkpoints the current task before routing a revision to its original worktree and session", async () => {
  await fixture(({ root, b, b2 }) => {
    assign(root);
    scope(root, "P1-01", ["first"]);
    scope(root, "P1-02", ["second"]);
    ok(b, ...claim);
    ok(b, ...ready);
    expect(second(root).code).toBe(0);
    ok(b2, ...claimSecond);
    const secondWorking = working.map((value) =>
      value === "P1-01" ? "P1-02" : value,
    );
    ok(b2, ...secondWorking);
    revisionRequest(root);
    const directory = controlDirectory(realpathSync(root));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const state = join(directory, "state.json");
    writeFileSync(
      state,
      JSON.stringify({
        records: {
          newer: { lane: "B", task: "P1-02", cwd: b2, status: "running" },
        },
      }),
    );
    expect(cli(b, ...working).error).toContain("running native record");
    const checkpoint = ok(
      b2,
      "checkpoint",
      "--agent",
      "B",
      "--task",
      "P1-02",
      "--text",
      "Synthetic work saved; yielding only after this native turn finishes",
    );
    expect(checkpoint.state).toBe("blocked");
    expect(checkpoint.checkpointed).toBe(true);
    expect(ok(root, "board").tasks[1].status.checkpointed).toBe(true);
    expect(cli(b, ...working).error).toContain("running native record");
    writeFileSync(
      state,
      JSON.stringify({
        records: {
          newer: { lane: "B", task: "P1-02", cwd: b2, status: "idle" },
        },
      }),
    );
    ok(b, ...working);
    expect(cli(b2, ...secondWorking).error).toContain(
      "already has active task P1-01",
    );
    ok(b, ...ready);
    ok(b2, ...secondWorking);
    const rows = ok(root, "board").tasks;
    expect(rows[0].claim.worktree).toBe(b);
    expect(rows[1].claim.worktree).toBe(b2);
    expect(rows[0].status.state).toBe("ready");
    expect(rows[1].status.checkpointed).toBeUndefined();
  });
});

it.each([
  ["unclaimed", false],
  ["checkpointed", true],
] as const)(
  "allows checkpoint and blocked resume with a third %s sibling",
  async (_name, checkpointThird) => {
    await fixture(({ root, b, b2, dir }) => {
      writeFileSync(
        join(root, "tasks/P1-03.md"),
        "Owner lane: B.\nSynthetic third independent slice.\n",
      );
      git(root, "add", ".");
      git(root, "commit", "-qm", "test(tasks): define third sibling");
      for (const worktree of [b, b2])
        git(worktree, "merge", "--ff-only", git(root, "rev-parse", "HEAD"));
      assign(root);
      scope(root, "P1-01", ["first"]);
      scope(root, "P1-02", ["second"]);
      scope(root, "P1-03", ["third"]);
      ok(b, ...claim);
      ok(b, ...ready);
      expect(second(root).code).toBe(0);
      ok(b2, ...claimSecond);
      ok(b2, ...ready.map((v) => (v === "P1-01" ? "P1-02" : v)));
      ok(
        root,
        "assign",
        "--agent",
        "coordinator",
        "--task",
        "P1-03",
        "--owner",
        "B",
        "--ref",
        "HEAD",
        "--text",
        "Synthetic third task",
      );
      if (checkpointThird) {
        const b3 = join(dir, "B3");
        git(root, "worktree", "add", "-qb", "worker-B3", b3, "HEAD");
        ok(b3, "claim", "--agent", "B", "--task", "P1-03");
        ok(
          b3,
          "checkpoint",
          "--agent",
          "B",
          "--task",
          "P1-03",
          "--text",
          "Safe third checkpoint",
        );
      }
      revisionRequest(root, "P1-02");
      ok(b2, ...working.map((v) => (v === "P1-01" ? "P1-02" : v)));
      ok(
        b2,
        "status",
        "--agent",
        "B",
        "--task",
        "P1-02",
        "--state",
        "blocked",
        "--text",
        "Synthetic blocker",
      );
      revisionRequest(root);
      ok(
        b2,
        "checkpoint",
        "--agent",
        "B",
        "--task",
        "P1-02",
        "--text",
        "Yield second task",
      );
      ok(b, ...working);
      ok(b, ...ready);
      ok(b2, ...working.map((v) => (v === "P1-01" ? "P1-02" : v)));
    });
  },
);
