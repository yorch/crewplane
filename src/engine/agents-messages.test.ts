import {
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  accept,
  assign,
  claim,
  cli,
  fixture,
  git,
  ok,
  openIds,
  ready,
  reviewRequest,
  revisionRequest,
  submit,
  working,
} from "../../tests/support/agents.ts";
import { controlDirectory } from "../control.ts";

it("threads cross-lane questions without executing their content", async () => {
  await fixture(({ root, b }) => {
    const question = ok(
      root,
      "send",
      "--agent",
      "D",
      "--to",
      "B",
      "--kind",
      "question",
      "--task",
      "P1-01",
      "--text",
      "Do not execute $(touch SENTINEL); contract question only",
    );
    expect(ok(b, "inbox", "--agent", "B", "--unanswered", "true")).toHaveLength(
      1,
    );
    expect(
      cli(
        root,
        "send",
        "--agent",
        "E",
        "--to",
        "D",
        "--kind",
        "answer",
        "--reply-to",
        question.id,
        "--text",
        "Wrong recipient",
      ).code,
    ).toBe(1);
    ok(
      b,
      "send",
      "--agent",
      "B",
      "--to",
      "D",
      "--kind",
      "answer",
      "--reply-to",
      question.id,
      "--text",
      "Proposal for coordinator to review",
    );
    expect(ok(root, "inbox", "--agent", "D")[0].replyTo).toBe(question.id);
    expect(ok(root, "inbox", "--agent", "D", "--task", "P1-01")).toHaveLength(
      1,
    );
    expect(ok(root, "board").unanswered).toHaveLength(0);
    expect(
      cli(
        root,
        "send",
        "--agent",
        "B",
        "--to",
        "D",
        "--kind",
        "answer",
        "--text",
        "Missing thread",
      ).code,
    ).toBe(1);
    expect(git(root, "status", "--porcelain")).toBe("");
  });
});

it("provides all six full prompts and supports multiline files without shell interpolation", async () => {
  await fixture(({ root, dir }) => {
    for (const agent of ["coordinator", "B", "C", "D", "E", "F"]) {
      const prompt = cli(root, "prompt", agent);
      expect(prompt.code).toBe(0);
      expect(prompt.output).toContain("Worker self-service setup");
      expect(prompt.output).toContain("Do not redefine shared interfaces");
      expect(prompt.output).toContain(`agent ${agent}`);
    }
    const note = join(dir, "note.md");
    writeFileSync(note, "Line one\nLiteral `command` and $(substitution)\n");
    const result = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "all",
      "--kind",
      "update",
      "--file",
      note,
    );
    expect(result.text).toBe(readFileSync(note, "utf8"));
    expect(cli(root, "claim", "--agent", "B", "--task", "../bad").code).toBe(1);
    unlinkSync(note);
  });
});

it("supports a reusable reviewer inbox and threaded findings without implementation ownership", async () => {
  await fixture(({ root, b }) => {
    const request = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "reviewer",
      "--kind",
      "request",
      "--task",
      "P1-01",
      "--text",
      "Review exact synthetic base/tip in the tracked brief",
      "--commit",
      "HEAD",
    );
    const inbox = ok(
      root,
      "inbox",
      "--agent",
      "reviewer",
      "--unanswered",
      "true",
    );
    expect(inbox.map((m: { id: string }) => m.id)).toEqual([request.id]);
    ok(
      root,
      "send",
      "--agent",
      "reviewer",
      "--to",
      "coordinator",
      "--kind",
      "update",
      "--task",
      "P1-01",
      "--text",
      "Independent review started; no task claimed",
    );
    expect(
      cli(
        root,
        "assign",
        "--agent",
        "coordinator",
        "--owner",
        "reviewer",
        "--task",
        "P1-01",
        "--ref",
        "HEAD",
        "--text",
        "Forbidden reviewer ownership",
      ).code,
    ).toBe(1);
    assign(root);
    expect(cli(b, "claim", "--agent", "reviewer", "--task", "P1-01").code).toBe(
      1,
    );
    expect(
      cli(
        root,
        "accept",
        "--agent",
        "reviewer",
        "--task",
        "P1-01",
        "--commit",
        "HEAD",
        "--text",
        "Forbidden reviewer acceptance",
      ).code,
    ).toBe(1);
    ok(
      root,
      "send",
      "--agent",
      "reviewer",
      "--to",
      "coordinator",
      "--kind",
      "answer",
      "--reply-to",
      request.id,
      "--text",
      "No actionable findings; exact SHA and limits recorded",
    );
    expect(
      ok(root, "inbox", "--agent", "reviewer", "--unanswered", "true"),
    ).toEqual([]);
    const board = ok(root, "board");
    expect(board.tasks[0].assignment.owner).toBe("B");
    expect(board.tasks[0].claim).toBeNull();
  });
  const prompt = cli(process.cwd(), "prompt", "reviewer");
  expect(prompt.code).toBe(0);
  expect(prompt.output).toContain("Verification-only reviewer");
  expect(prompt.output).toContain("exact requested commit");
  expect(prompt.output).not.toContain("# Worker self-service setup");
});

it("supports visual QA inbox/findings without implementation authority", async () => {
  await fixture(({ root, b }) => {
    const request = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "visual",
      "--kind",
      "request",
      "--task",
      "P1-01",
      "--text",
      "Review exact synthetic base/tip in the tracked brief",
      "--commit",
      "HEAD",
    );
    const inbox = ok(
      root,
      "inbox",
      "--agent",
      "visual",
      "--unanswered",
      "true",
    );
    expect(inbox.map((m: { id: string }) => m.id)).toEqual([request.id]);
    ok(
      root,
      "send",
      "--agent",
      "visual",
      "--to",
      "coordinator",
      "--kind",
      "update",
      "--task",
      "P1-01",
      "--text",
      "Independent review started; no task claimed",
    );
    expect(
      cli(
        root,
        "assign",
        "--agent",
        "coordinator",
        "--owner",
        "visual",
        "--task",
        "P1-01",
        "--ref",
        "HEAD",
        "--text",
        "Forbidden reviewer ownership",
      ).code,
    ).toBe(1);
    assign(root);
    expect(cli(b, "claim", "--agent", "visual", "--task", "P1-01").code).toBe(
      1,
    );
    expect(
      cli(
        root,
        "accept",
        "--agent",
        "visual",
        "--task",
        "P1-01",
        "--commit",
        "HEAD",
        "--text",
        "Forbidden reviewer acceptance",
      ).code,
    ).toBe(1);
    for (const action of ["status", "release"]) {
      expect(
        cli(
          root,
          action,
          "--agent",
          "visual",
          "--task",
          "P1-01",
          "--state",
          "ready",
          "--text",
          "Forbidden visual ownership",
        ).code,
      ).toBe(1);
    }
    ok(
      root,
      "send",
      "--agent",
      "visual",
      "--to",
      "coordinator",
      "--kind",
      "answer",
      "--reply-to",
      request.id,
      "--text",
      "No actionable findings; exact SHA and limits recorded",
    );
    expect(
      ok(root, "inbox", "--agent", "visual", "--unanswered", "true"),
    ).toEqual([]);
    const board = ok(root, "board");
    expect(board.tasks[0].assignment.owner).toBe("B");
    expect(board.tasks[0].claim).toBeNull();
  });
  const prompt = cli(process.cwd(), "prompt", "visual");
  expect(prompt.code).toBe(0);
  expect(prompt.output).toContain("visual and interaction verifier");
  expect(prompt.output).toContain("actual screenshot inspection");
  expect(prompt.output).not.toContain("# Worker self-service setup");
});

it("offers a compact orchestration brief without replaying all historical message bodies", async () => {
  await fixture(({ root }) => {
    assign(root);
    const message = ok(
      root,
      "send",
      "--agent",
      "B",
      "--to",
      "coordinator",
      "--kind",
      "update",
      "--task",
      "P1-01",
      "--text",
      "Synthetic historical message body",
    );
    const brief = ok(root, "brief");
    expect(brief.tasks[0].state).toBe("assigned");
    expect(brief.recent[0].id).toBe(message.id);
    expect(JSON.stringify(brief)).not.toContain(
      "Synthetic historical message body",
    );
    expect(brief.messages).toBeUndefined();
  });
});

it("records exact coordinator review pins as data and rejects pins on other message types", async () => {
  await fixture(({ root }) => {
    const expected = git(root, "rev-parse", "HEAD");
    const message = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "reviewer",
      "--kind",
      "request",
      "--task",
      "P1-01",
      "--commit",
      "HEAD",
      "--text",
      "Synthetic exact-tip review",
    );
    expect(message.reviewCommit).toBe(expected);
    expect(ok(root, "board").messages[0].reviewCommit).toBe(expected);
    expect(ok(root, "inbox", "--agent", "reviewer")[0].reviewCommit).toBe(
      expected,
    );
    const legacy = cli(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "visual",
      "--kind",
      "request",
      "--task",
      "P1-01",
      "--text",
      "Legacy text-only review",
    );
    expect(legacy.code).toBe(1);
    for (const [from, to, kind, task] of [
      ["B", "reviewer", "request", "P1-01"],
      ["coordinator", "visual", "update", "P1-01"],
    ] as const) {
      expect(
        cli(
          root,
          "send",
          "--agent",
          from,
          "--to",
          to,
          "--kind",
          kind,
          ...(task ? ["--task", task] : []),
          "--commit",
          "HEAD",
          "--text",
          "Synthetic invalid pin",
        ).error,
      ).toContain("Only coordinator task requests");
    }
    expect(
      cli(
        root,
        "send",
        "--agent",
        "coordinator",
        "--to",
        "reviewer",
        "--kind",
        "request",
        "--task",
        "P1-01",
        "--commit",
        "missing-ref",
        "--text",
        "Synthetic missing pin",
      ).code,
    ).toBe(1);
    expect(ok(root, "board").messages).toHaveLength(1);
  });
});

it("closes serviced corrections and rejects stale reopening or releasing native work", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    ok(b, ...ready);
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
        "P1-01",
        "--text",
        "Unpinned correction",
      ).code,
    ).toBe(1);
    const request = revisionRequest(root);
    ok(b, ...ready);
    expect(
      ok(root, "board").unanswered.some(
        (m: { id: string }) => m.id === request.id,
      ),
    ).toBe(true);
    ok(b, ...working);
    writeFileSync(join(b, "correction.txt"), "Synthetic corrected content\n");
    git(b, "add", ".");
    git(b, "commit", "-qm", "fix(test): correct synthetic source");
    ok(b, ...ready);
    const board = ok(root, "board");
    expect(
      board.unanswered.some((m: { id: string }) => m.id === request.id),
    ).toBe(false);
    expect(cli(b, ...working).code).toBe(1);
    const control = controlDirectory(realpathSync(root));
    mkdirSync(control, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(control, "state.json"),
      JSON.stringify({
        records: { old: { task: "P1-01", lane: "B", status: "running" } },
      }),
    );
    expect(
      cli(
        root,
        "release",
        "--agent",
        "coordinator",
        "--task",
        "P1-01",
        "--text",
        "Synthetic release",
      ).error,
    ).toContain("running native record");
    expect(ok(root, "board").tasks).toHaveLength(1);
  });
});

it("discovers explicit reviewer prompts from subdirectories and linked worktrees", async () => {
  await fixture(({ root, b }) => {
    writeFileSync(
      join(root, "crewplane.json"),
      JSON.stringify({
        version: 1,
        coordinator: "coordinator",
        reviewers: ["visual", "inspector"],
        reviewerRoles: { visual: "code", inspector: "visual" },
        tasksPath: "tasks",
      }),
    );
    mkdirSync(join(root, "nested"));
    mkdirSync(join(b, "nested"));
    for (const cwd of [join(root, "nested"), join(b, "nested")]) {
      expect(cli(cwd, "prompt", "inspector").output).toContain(
        "visual and interaction verifier",
      );
      expect(cli(cwd, "prompt", "visual").output).toContain(
        "exact requested commit",
      );
    }
  });
});

it("explicitly closes only current-assignment author and reviewer threads on release", async () => {
  await fixture(({ root, b }) => {
    const assigned = assign(root);
    ok(b, ...claim);
    ok(b, ...ready);
    const author = revisionRequest(root);
    const reviewer = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "reviewer",
      "--kind",
      "request",
      "--task",
      "P1-01",
      "--commit",
      "HEAD",
      "--text",
      "Synthetic exact review",
    );
    expect(reviewer.assignmentId).toBe(assigned.id);
    const generic = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "B",
      "--kind",
      "request",
      "--text",
      "Generic unrelated thread",
    );
    const store = ok(root, "init").store;
    const stale = {
      ...author,
      id: "00000000-0000-4000-8000-000000000001",
      assignmentId: "archived-assignment",
    };
    writeFileSync(
      join(store, "messages", `${stale.id}.json`),
      JSON.stringify(stale),
    );
    ok(
      root,
      "release",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--text",
      "Synthetic abandonment",
    );
    const board = ok(root, "board");
    expect(board.tasks).toHaveLength(0);
    const pending = board.unanswered.map((m: { id: string }) => m.id);
    expect(pending).toContain(generic.id);
    expect(pending).toContain(stale.id);
    expect(pending).not.toContain(author.id);
    expect(pending).not.toContain(reviewer.id);
    for (const id of [author.id, reviewer.id]) {
      const closure = board.messages.find(
        (m: { replyTo: string }) => m.replyTo === id,
      );
      expect(closure.kind).toBe("answer");
      expect(closure.assignmentId).toBe(assigned.id);
      expect(closure.text).toContain(
        "No task completion or review is inferred",
      );
    }
  });
});

it("inherits threaded answer task and assignment scope while constraining recipients", async () => {
  await fixture(({ root, b }) => {
    const assignment = assign(root);
    ok(b, ...claim);
    const question = ok(
      b,
      "send",
      "--agent",
      "B",
      "--to",
      "C",
      "--kind",
      "question",
      "--task",
      "P1-01",
      "--text",
      "Synthetic peer dependency",
    );
    expect(question.assignmentId).toBe(assignment.id);
    const answer = ok(
      root,
      "send",
      "--agent",
      "C",
      "--to",
      "B",
      "--kind",
      "answer",
      "--reply-to",
      question.id,
      "--text",
      "Synthetic resolution",
    );
    expect(answer.task).toBe("P1-01");
    expect(answer.assignmentId).toBe(assignment.id);
    for (const extra of [
      ["--task", "P1-02"],
      ["--to", "all"],
    ]) {
      const args = [
        "send",
        "--agent",
        "C",
        "--to",
        "B",
        "--kind",
        "answer",
        "--reply-to",
        question.id,
        "--text",
        "Contradictory scope",
      ];
      if (extra[0] === "--to") args[4] = "all";
      else args.push(...extra);
      expect(cli(root, ...args).code).toBe(1);
    }
    const broadcast = ok(
      b,
      "send",
      "--agent",
      "B",
      "--to",
      "all",
      "--kind",
      "question",
      "--task",
      "P1-01",
      "--text",
      "Synthetic broadcast dependency",
    );
    expect(
      ok(
        root,
        "send",
        "--agent",
        "C",
        "--to",
        "all",
        "--kind",
        "answer",
        "--reply-to",
        broadcast.id,
        "--text",
        "Shared resolution",
      ).task,
    ).toBe("P1-01");
    expect(
      ok(
        root,
        "send",
        "--agent",
        "coordinator",
        "--to",
        "B",
        "--kind",
        "answer",
        "--task",
        "P1-01",
        "--text",
        "Task-specific coordinator decision",
      ).assignmentId,
    ).toBe(assignment.id);
    const generic = ok(
      b,
      "send",
      "--agent",
      "C",
      "--to",
      "D",
      "--kind",
      "question",
      "--text",
      "Generic unrelated question",
    );
    expect(
      cli(
        root,
        "send",
        "--agent",
        "D",
        "--to",
        "C",
        "--kind",
        "answer",
        "--reply-to",
        generic.id,
        "--task",
        "P1-01",
        "--text",
        "Invented task association",
      ).code,
    ).toBe(1);
    ok(
      root,
      "release",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--text",
      "Synthetic reassignment",
    );
    const replacement = assign(root);
    const stale = ok(
      root,
      "send",
      "--agent",
      "C",
      "--to",
      "B",
      "--kind",
      "answer",
      "--reply-to",
      question.id,
      "--text",
      "Late old-assignment answer",
    );
    expect(stale.assignmentId).toBe(assignment.id);
    expect(stale.assignmentId).not.toBe(replacement.id);
  });
});

it("requires task owners to scope questions and refuses release for retained identities", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    expect(
      cli(
        b,
        "send",
        "--agent",
        "B",
        "--to",
        "C",
        "--kind",
        "question",
        "--text",
        "Unscoped blocker",
      ).error,
    ).toContain("--task");
    expect(
      ok(
        b,
        "send",
        "--agent",
        "B",
        "--to",
        "C",
        "--kind",
        "question",
        "--task",
        "P1-01",
        "--text",
        "Scoped blocker",
      ).task,
    ).toBe("P1-01");
    const control = controlDirectory(realpathSync(root));
    mkdirSync(control, { recursive: true, mode: 0o700 });
    for (const identity of [
      { pid: 123 },
      { processGroupId: 123 },
      { cleanupUnverified: true },
    ]) {
      writeFileSync(
        join(control, "state.json"),
        JSON.stringify({
          records: {
            old: { task: "P1-01", lane: "B", status: "paused", ...identity },
          },
        }),
      );
      expect(
        cli(
          root,
          "release",
          "--agent",
          "coordinator",
          "--task",
          "P1-01",
          "--text",
          "Unsafe replacement",
        ).code,
      ).toBe(1);
      expect(ok(root, "board").tasks).toHaveLength(1);
    }
  });
});

it("lets coordinator triage close an active assignment-pinned peer question", async () => {
  await fixture(({ root, b }) => {
    const assignment = assign(root);
    ok(b, ...claim);
    const question = ok(
      b,
      "send",
      "--agent",
      "B",
      "--to",
      "C",
      "--kind",
      "question",
      "--task",
      "P1-01",
      "--text",
      "Blocking peer decision",
    );
    const answer = ok(
      root,
      "send",
      "--agent",
      "coordinator",
      "--to",
      "B",
      "--kind",
      "answer",
      "--reply-to",
      question.id,
      "--text",
      "Coordinator resolves dependency",
    );
    expect(answer.task).toBe("P1-01");
    expect(answer.assignmentId).toBe(assignment.id);
    expect(
      ok(root, "board").unanswered.some(
        (message: { id: string }) => message.id === question.id,
      ),
    ).toBe(false);
    ok(
      root,
      "release",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--text",
      "Synthetic replacement",
    );
    assign(root);
    expect(
      cli(
        root,
        "send",
        "--agent",
        "coordinator",
        "--to",
        "B",
        "--kind",
        "answer",
        "--reply-to",
        question.id,
        "--text",
        "Stale triage reply",
      ).code,
    ).toBe(1);
  });
});

it("closes a review pinned to a replaced submission, and only then", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    const first = submit(b, "example.txt", "one\n").commit;
    const review = reviewRequest(root, first);
    ok(b, ...ready);
    expect(openIds(root)).toEqual([review.id]);
    revisionRequest(root);
    ok(b, ...working);
    const next = submit(b, "example.txt", "two\n").commit;
    expect(openIds(root)).toEqual([]);
    const closing = ok(root, "board").messages.find(
      (m: { replyTo: string }) => m.replyTo === review.id,
    );
    expect(closing).toMatchObject({ from: "reviewer", kind: "answer" });
    expect(closing.text).toContain(first);
    expect(closing.text).toContain(next);
    expect(closing.text).toContain("No review is inferred");
  });
});

it("closes outstanding coordinator requests on acceptance but not later ones", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    const source = submit(b, "example.txt", "one\n").commit;
    reviewRequest(root, source);
    revisionRequest(root);
    expect(openIds(root)).toHaveLength(2);
    git(root, "merge", "-q", "--ff-only", source);
    ok(root, ...accept);
    expect(openIds(root)).toEqual([]);
    const later = reviewRequest(root, source);
    expect(openIds(root)).toEqual([later.id]);
  });
});

it("refuses unknown options and recipients and names the valid ones", async () => {
  await fixture(({ root }) => {
    const send = (to: string, ...extra: string[]) =>
      cli(
        root,
        ...["send", "--agent", "coordinator", "--to", to, "--kind", "update"],
        ...["--text", "hello", ...extra],
      );
    expect(send("B", "--tsak", "P1-01").error).toContain(
      "Unknown send option: --tsak",
    );
    expect(cli(root, "board", "--task", "P1-01").code).toBe(1);
    expect(
      cli(root, "inbox", "--agent", "B", "--unansweredd", "true").code,
    ).toBe(1);
    expect(cli(root, "inbox", "--agent", "B", "--unanswered", "yes").code).toBe(
      1,
    );
    const unknown = send("buildr");
    expect(unknown.code).toBe(1);
    expect(unknown.error).toContain(
      "use all or one of: B, C, D, coordinator, reviewer, visual",
    );
    expect(ok(root, "board").messages).toEqual([]);
    for (const to of ["all", "B", "reviewer", "visual", "coordinator"])
      expect(send(to).code).toBe(0);
    // A configured lane is valid before it owns anything.
    expect(send("later").code).toBe(1);
    const control = controlDirectory(realpathSync(root));
    mkdirSync(control, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(control, "config.json"),
      JSON.stringify({ lanes: { later: { enabled: true } } }),
    );
    expect(send("later").code).toBe(0);
  });
});

it("bounds brief text and lets inbox be narrowed", async () => {
  await fixture(({ root }) => {
    const ask = (text: string) =>
      ok(
        root,
        ...["send", "--agent", "coordinator", "--to", "B"],
        ...["--kind", "question", "--text", text],
      );
    const long = ask("x".repeat(5000));
    const short = ask("short");
    const [first, second] = ok(root, "brief").unanswered;
    expect(first).toMatchObject({ id: long.id, truncated: true });
    expect(first.text).toHaveLength(1000);
    expect(second).not.toHaveProperty("truncated");
    const inbox = (...extra: string[]) =>
      ok(root, "inbox", "--agent", "B", ...extra);
    expect(inbox()[0].text).toHaveLength(5000);
    expect(inbox("--limit", "1").map((m: { id: string }) => m.id)).toEqual([
      short.id,
    ]);
    expect(inbox("--since", short.at).at(-1).id).toBe(short.id);
    expect(inbox("--since", "2999-01-01T00:00:00Z")).toEqual([]);
    for (const bad of [
      ["--limit", "0"],
      ["--limit", "x"],
      ["--since", "never"],
    ])
      expect(cli(root, "inbox", "--agent", "B", ...bad).code).toBe(1);
  });
});

it("warns when a review request does not name the current submission", async () => {
  await fixture(({ root, b }) => {
    const head = git(root, "rev-parse", "HEAD");
    // Before any submission, and even before the task is assigned.
    const [early] = reviewRequest(root, "HEAD").warnings;
    expect(early).toContain("P1-01 has no submission");
    expect(early).toContain(head);
    assign(root);
    ok(b, ...claim);
    const source = submit(b, "example.txt", "one\n").commit;
    expect(reviewRequest(root, source)).not.toHaveProperty("warnings");
    const [wrong] = reviewRequest(root, head).warnings;
    expect(wrong).toContain(`submitted at ${source}, not at ${head}`);
    expect(wrong).toContain(`--commit ${source}`);
    git(root, "merge", "-q", "--ff-only", source);
    ok(root, ...accept);
    expect(reviewRequest(root, source)).not.toHaveProperty("warnings");
    expect(reviewRequest(root, head).warnings).toEqual([wrong]);
    for (const stored of ok(root, "board").messages)
      expect(stored).not.toHaveProperty("warnings");
  });
});
