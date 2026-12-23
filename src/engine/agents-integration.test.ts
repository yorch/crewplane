import { readFileSync, writeFileSync } from "node:fs";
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
  race,
  ready,
  revisionRequest,
  scope,
  second,
  submit,
  working,
} from "../../tests/support/agents.ts";

it("says why a task card's owner was not accepted", async () => {
  await fixture(async ({ root }) => {
    writeFileSync(join(root, "tasks/P1-09.md"), "See **Owner: B** above.\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "card without an owner field");
    const attempt = (task: string) =>
      JSON.stringify(
        cli(
          root,
          ...["assign", "--agent", "coordinator", "--task", task],
          ...["--owner", "B", "--ref", "HEAD", "--text", "Synthetic"],
        ),
      );
    expect(attempt("P1-09")).toContain("has no owner field");
    expect(attempt("P1-03")).toContain("which names C");
  });
});

it("shares a board across linked worktrees and allows exactly one concurrent claim", async () => {
  await fixture(async ({ root, b, b2 }) => {
    expect(ok(root, "init").store).toBe(ok(b, "init").store);
    assign(root);
    const results = await Promise.all([race(b, ...claim), race(b2, ...claim)]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
    const board = ok(root, "board");
    expect(
      cli(
        root,
        "assign",
        "--agent",
        "coordinator",
        "--task",
        "P1-02",
        "--owner",
        "B",
        "--ref",
        "HEAD",
        "--text",
        "No parallel task for B",
      ).code,
    ).toBe(1);
    expect(board.tasks).toHaveLength(1);
    expect(board.tasks[0].claim.agent).toBe("B");
    expect([b, b2]).toContain(board.tasks[0].claim.worktree);
    expect(
      cli(
        root,
        "assign",
        "--agent",
        "coordinator",
        "--task",
        "P1-01",
        "--owner",
        "B",
        "--ref",
        "HEAD",
        "--text",
        "No overwrite",
      ).code,
    ).toBe(1);
  });
});

it("enforces lane/worktree ownership, clean handoff and integration ancestry", async () => {
  await fixture(({ root, b, b2 }) => {
    expect(
      cli(
        root,
        "assign",
        "--agent",
        "D",
        "--task",
        "P1-01",
        "--owner",
        "B",
        "--ref",
        "HEAD",
        "--text",
        "Wrong owner",
      ).code,
    ).toBe(1);
    assign(root);
    expect(cli(root, ...claim).code).toBe(1);
    ok(b, ...claim);
    expect(
      cli(
        b2,
        "status",
        "--agent",
        "B",
        "--task",
        "P1-01",
        "--state",
        "working",
        "--text",
        "Wrong worktree",
      ).code,
    ).toBe(1);
    expect(cli(root, ...accept).code).toBe(1);
    writeFileSync(join(b, "example.txt"), "Synthetic change\n");
    expect(cli(b, ...ready).code).toBe(1);
    git(b, "add", "example.txt");
    git(b, "commit", "-qm", "synthetic task slice");
    const handoff = ok(b, ...ready);
    expect(cli(root, ...accept).code).toBe(1);
    git(root, "merge", "--ff-only", handoff.commit);
    expect(ok(root, ...accept).commit).toBe(handoff.commit);
    expect(
      cli(
        b,
        "status",
        "--agent",
        "B",
        "--task",
        "P1-01",
        "--state",
        "working",
        "--text",
        "Already accepted",
      ).code,
    ).toBe(1);
  });
});

it("archives an abandoned task before reassignment and rejects its old worktree", async () => {
  await fixture(({ root, b, b2 }) => {
    assign(root);
    ok(b, ...claim);
    const released = ok(
      root,
      "release",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--text",
      "Test session stopped; preserved old branch",
    );
    expect(
      JSON.parse(readFileSync(join(released.archive, "claim.json"), "utf8"))
        .worktree,
    ).toBe(b);
    assign(root);
    ok(b2, ...claim);
    expect(
      cli(
        b,
        "status",
        "--agent",
        "B",
        "--task",
        "P1-01",
        "--state",
        "working",
        "--text",
        "Obsolete writer",
      ).code,
    ).toBe(1);
    expect(ok(root, "board").tasks[0].claim.worktree).toBe(b2);
  });
});

it.each(["squash", "rebase"])(
  "records equivalent %s integration and rejects unrelated changes",
  async (strategy) => {
    await fixture(({ root, b }) => {
      assign(root);
      ok(b, ...claim);
      writeFileSync(join(b, "example.txt"), "Synthetic source change\n");
      git(b, "add", ".");
      git(b, "commit", "-qm", "feat(test): add synthetic source");
      const source = ok(b, ...ready).commit;
      writeFileSync(join(root, "other.txt"), "Concurrent coordinator change\n");
      git(root, "add", ".");
      git(root, "commit", "-qm", "chore(test): add coordinator change");
      const base = git(root, "rev-parse", "HEAD");
      const options = ["--strategy", strategy, "--integration-base", base];
      expect(cli(root, ...accept, ...options).code).toBe(1);
      if (strategy === "squash") {
        git(root, "merge", "--squash", source);
        git(root, "commit", "-qm", "feat(test): integrate synthetic source");
      } else {
        git(root, "cherry-pick", source);
      }
      expect(cli(root, ...accept).code).toBe(1);
      const accepted = ok(root, ...accept, ...options);
      expect(accepted.sourceCommit).toBe(source);
      expect(accepted.strategy).toBe(strategy);
      expect(accepted.integrationBase).toBe(base);
      expect(accepted.commit).not.toBe(source);
    });
  },
);

it("rejects merge commits even when handoff ancestry is preserved", async () => {
  await fixture(({ root, b }) => {
    const base = assign(root).baseCommit;
    ok(b, ...claim);
    writeFileSync(join(b, "example.txt"), "Synthetic source change\n");
    git(b, "add", ".");
    git(b, "commit", "-qm", "feat(test): add synthetic source");
    const source = ok(b, ...ready).commit;
    git(root, "merge", "--no-ff", "-m", "Synthetic forbidden merge", source);
    const result = cli(root, ...accept, "--integration-base", base);
    expect(result.code).toBe(1);
    expect(result.error).toContain("must not introduce merge commits");
  });
});

it("allows disjoint frozen submissions while preserving tips and original resources", async () => {
  await fixture(({ root, b, b2 }) => {
    assign(root);
    scope(root, "P1-01", ["packages/first/"]);
    scope(root, "P1-02", ["packages/second"]);
    ok(b, ...claim);
    writeFileSync(
      join(b, "first.txt"),
      "Independent authored synthetic work\n",
    );
    git(b, "add", ".");
    git(b, "commit", "-qm", "feat(test): freeze first submission");
    ok(b, ...ready);
    const frozen = ok(root, "board").tasks[0];
    expect(second(root).code).toBe(0);
    expect(cli(b, ...claimSecond).error).toContain("Worktree already claimed");
    ok(b2, ...claimSecond);
    expect(cli(b, ...working).error).toContain("already has active task P1-02");
    expect(ok(root, "board").tasks[0]).toEqual(frozen);
    ok(b2, ...ready.map((v) => (v === "P1-01" ? "P1-02" : v)));
    revisionRequest(root);
    ok(b, ...working);
    expect(
      cli(
        b2,
        "status",
        "--agent",
        "B",
        "--task",
        "P1-02",
        "--state",
        "working",
        "--text",
        "Concurrent revision",
      ).code,
    ).toBe(1);
    expect(
      cli(
        root,
        "scope",
        "--agent",
        "coordinator",
        "--task",
        "P1-02",
        "--paths-json",
        '["packages/first/child"]',
      ).error,
    ).toContain("overlap");
  });
});

it.each(["assigned", "claimed", "working", "blocked"])(
  "refuses a second assignment while the first is %s",
  async (state) => {
    await fixture(({ root, b }) => {
      assign(root);
      scope(root, "P1-01", ["first"]);
      scope(root, "P1-02", ["second"]);
      if (state !== "assigned") ok(b, ...claim);
      if (["working", "blocked"].includes(state))
        ok(
          b,
          "status",
          "--agent",
          "B",
          "--task",
          "P1-01",
          "--state",
          state,
          "--text",
          "Synthetic state",
        );
      expect(second(root).error).toContain("already has active task");
    });
  },
);

it("rejects an unaccepted author baseline even when its committed card matches", async () => {
  await fixture(({ root, b }) => {
    writeFileSync(join(b, "unaccepted.txt"), "Unaccepted synthetic source\n");
    git(b, "add", ".");
    git(b, "commit", "-qm", "feat(test): add unaccepted work");
    expect(second(root, git(b, "rev-parse", "HEAD")).error).toContain(
      "primary HEAD or its ancestor",
    );
    expect(second(root, git(root, "rev-parse", "HEAD")).code).toBe(0);
  });
});

it("keeps the losing frozen submission intact after concurrent revision attempts", async () => {
  await fixture(async ({ root, b, b2 }) => {
    assign(root);
    scope(root, "P1-01", ["first"]);
    scope(root, "P1-02", ["second"]);
    ok(b, ...claim);
    ok(b, ...ready);
    expect(second(root).code).toBe(0);
    ok(b2, ...claimSecond);
    ok(b2, ...ready.map((value) => (value === "P1-01" ? "P1-02" : value)));
    const secondWorking = working.map((value) =>
      value === "P1-01" ? "P1-02" : value,
    );
    revisionRequest(root);
    revisionRequest(root, "P1-02");
    const results = await Promise.all([
      race(b, ...working),
      race(b2, ...secondWorking),
    ]);
    expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
    const losingIndex = results.findIndex((result) => result.code !== 0);
    const loser = losingIndex === 0 ? b : b2;
    const task = losingIndex === 0 ? "P1-01" : "P1-02";
    const frozen = ok(root, "board").tasks.find(
      (entry: { task: string }) => entry.task === task,
    );
    expect(
      cli(
        loser,
        "status",
        "--agent",
        "B",
        "--task",
        task,
        "--state",
        "blocked",
        "--text",
        "Concurrent frozen-tip bypass",
      ).code,
    ).toBe(1);
    writeFileSync(
      join(loser, "replacement.txt"),
      "Independently authored hostile replacement\n",
    );
    git(loser, "add", ".");
    git(loser, "commit", "-qm", "fix(test): attempt frozen-tip replacement");
    expect(
      cli(loser, ...ready.map((value) => (value === "P1-01" ? task : value)))
        .code,
    ).toBe(1);
    expect(
      ok(root, "board").tasks.find(
        (entry: { task: string }) => entry.task === task,
      ),
    ).toEqual(frozen);
  });
});

it.each(["squash", "rebase"])(
  "accepts a %s integration whose diff is larger than 1 MiB and still detects a different one",
  async (strategy) => {
    await fixture(({ root, b }) => {
      assign(root);
      ok(b, ...claim);
      const base = git(root, "rev-parse", "HEAD");
      const line = "synthetic fixture line\n";
      const source = submit(b, "big.txt", line.repeat(70_000)).commit;
      const options = ["--strategy", strategy, "--integration-base", base];
      writeFileSync(join(root, "big.txt"), `${line.repeat(69_999)}changed\n`);
      git(root, "add", ".");
      git(root, "commit", "-qm", "feat(test): different content");
      expect(cli(root, ...accept, ...options).error).toContain(
        "Integrated changes differ from ready handoff",
      );
      git(root, "reset", "-q", "--hard", base);
      git(root, "merge", "--squash", source);
      git(root, "commit", "-qm", "feat(test): integrate big fixture");
      expect(ok(root, ...accept, ...options).sourceCommit).toBe(source);
    });
  },
);

it("refuses an ff integration base that already holds the submission", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    const source = submit(b, "example.txt", "one\n").commit;
    git(root, "merge", "--no-ff", "-m", "Synthetic forbidden merge", source);
    for (const base of ["HEAD", source]) {
      const result = cli(root, ...accept, "--integration-base", base);
      expect(result.code).toBe(1);
      expect(result.error).toMatch(/already contains|merge commits/);
    }
    expect(ok(root, "board").tasks[0].accepted).toBeNull();
  });
  // A submission without commits of its own has nothing to hide.
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    ok(b, ...ready);
    ok(root, ...accept, "--integration-base", "HEAD");
  });
});

it("lets the coordinator claim its next task in the primary checkout once the previous one is accepted", async () => {
  await fixture(({ root, b }) => {
    const own = (id: string) =>
      writeFileSync(
        join(root, `tasks/${id}.md`),
        "Owner: coordinator\nSynthetic.\n",
      );
    own("P2-01");
    own("P2-02");
    git(root, "add", ".");
    git(root, "commit", "-qm", "test: coordinator cards");
    const on = (id: string) => ["--agent", "coordinator", "--task", id];
    const take = (id: string) => {
      ok(
        root,
        ...["assign", ...on(id), "--owner", "coordinator", "--ref", "HEAD"],
        ...["--text", "Synthetic"],
      );
      return cli(root, "claim", ...on(id));
    };
    const submitted = (id: string) =>
      ok(
        root,
        ...["status", ...on(id), "--state", "ready", "--commit", "HEAD"],
        ...["--text", "Synthetic"],
      );
    scope(root, "P2-01", ["one"]);
    scope(root, "P2-02", ["two"]);
    expect(take("P2-01").code).toBe(0);
    submitted("P2-01");
    // Not accepted yet: the checkout still belongs to the submission.
    expect(take("P2-02").error).toContain("already claimed by P2-01");
    ok(
      root,
      ...["accept", ...on("P2-01"), "--commit", "HEAD", "--text", "Synthetic"],
    );
    expect(cli(root, "claim", ...on("P2-02")).error).toBe("");
    expect(ok(root, "board").tasks[1].claim.worktree).toBe(root);

    // A worker's checkout is still bound to its accepted task.
    assign(root);
    git(b, "merge", "-q", "--ff-only", "main");
    ok(b, ...claim);
    ok(b, ...ready);
    ok(root, ...accept);
    ok(
      root,
      ...["assign", "--agent", "coordinator", "--task", "P1-02"],
      ...["--owner", "B", "--ref", "HEAD", "--text", "Synthetic"],
    );
    expect(cli(b, "claim", "--agent", "B", "--task", "P1-02").error).toContain(
      "already claimed by P1-01",
    );
  });
});
