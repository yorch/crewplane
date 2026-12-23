import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  accept,
  assign,
  claim,
  claimSecond,
  cli,
  env,
  fixture,
  git,
  ok,
  race,
  ready,
  revisionRequest,
  scope,
  script,
  second,
  submit,
  working,
} from "../../tests/support/agents.ts";
import { controlDirectory } from "../control.ts";

it("fails closed for unknown scopes and segment overlaps, but permits similar names", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    ok(b, ...ready);
    expect(second(root).error).toContain("Unknown coordinator scope");
    scope(root, "P1-02", ["packages/intake"]);
    expect(second(root).error).toContain("Unknown coordinator scope");
    scope(root, "P1-01", ["packages/intake/child"]);
    expect(second(root).error).toContain("overlap");
    scope(root, "P1-01", ["packages/intake"]);
    expect(second(root).error).toContain("overlap");
    scope(root, "P1-01", ["packages/intake-other"]);
    expect(second(root).code).toBe(0);
  });
});

it("validates coordinator-only normalized scope metadata without executing input", async () => {
  await fixture(({ root }) => {
    for (const agent of ["B", "reviewer", "visual"]) {
      expect(
        cli(
          root,
          "scope",
          "--agent",
          agent,
          "--task",
          "P1-01",
          "--paths-json",
          '["safe"]',
        ).error,
      ).toMatch(/Only the coordinator|Verification roles/);
    }
    for (const paths of [
      [],
      ["/absolute"],
      ["../escape"],
      ["a/../b"],
      ["a//b"],
      ["a\\b"],
      ["a/**"],
      ["."],
      ["a/./b"],
      ["C:drive"],
      ["a?"],
      ["a\tb"],
      ["a\nb"],
      ["a\u2028b"],
      ["a\u007fb"],
      [" a"],
      ["a "],
      ["a /b"],
      ["a/ /b"],
      ["x".repeat(257)],
      Array.from({ length: 65 }, (_, i) => `path${i}`),
    ]) {
      expect(
        cli(
          root,
          "scope",
          "--agent",
          "coordinator",
          "--task",
          "P1-01",
          "--paths-json",
          JSON.stringify(paths),
        ).code,
      ).toBe(1);
    }
    expect(scope(root, "P1-01", ["safe/", "safe", "safe/sub"]).paths).toEqual([
      "safe",
      "safe/sub",
    ]);
    expect(scope(root, "P1-01", ["other"]).version).toBe(1);
    const literal = [
      "app/[slug]/page.tsx",
      "app/(shop)/[[...rest]]",
      "templates/{name}",
      "docs/my notes/a b.md",
    ];
    expect(scope(root, "P1-01", literal).paths).toEqual(literal);
    // Compared literally: brackets match only themselves.
    assign(root);
    scope(root, "P1-02", ["app/s", "docs/my"]);
    for (const path of ["app/[slug]", "docs/my notes"])
      expect(
        cli(
          root,
          ...["scope", "--agent", "coordinator", "--task", "P1-02"],
          ...["--paths-json", JSON.stringify([path])],
        ).error,
      ).toContain("scopes overlap with P1-01");
    expect(git(root, "status", "--porcelain")).toBe("");
  });
});

it("serializes concurrent different-task claims instead of allowing two writers", async () => {
  await fixture(async ({ root, b, b2 }) => {
    assign(root);
    scope(root, "P1-01", ["first"]);
    scope(root, "P1-02", ["second"]);
    ok(b, ...claim);
    ok(b, ...ready);
    expect(second(root).code).toBe(0);
    revisionRequest(root);
    const results = await Promise.all([
      race(b, ...working),
      race(b2, ...claimSecond),
    ]);
    expect(
      results.filter((result) => result.code === 0).length,
    ).toBeLessThanOrEqual(1);
    // The revision may see the queued assignment before the new claim wins the lock.
    if (results.every((result) => result.code !== 0)) ok(b2, ...claimSecond);
    const tasks = ok(root, "board").tasks;
    expect(
      tasks.filter(
        (entry: { status: { state: string } | null; claim: unknown }) =>
          entry.status?.state === "working" || (entry.claim && !entry.status),
      ).length,
    ).toBe(1);
  });
});

it("publishes coordinator-only versioned scheduling metadata with stable queue age", async () => {
  await fixture(({ root }) => {
    assign(root);
    const dependencies = [
      { taskId: "P1-02", require: "accepted", commit: null },
    ];
    const metadata = ok(
      root,
      "schedule",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--priority",
      "gate-critical",
      "--dependencies-json",
      JSON.stringify(dependencies),
      "--enqueued-at",
      "1000",
    );
    expect(metadata).toEqual({
      version: 1,
      priority: "gate-critical",
      dependsOn: dependencies,
      reviewOf: null,
      enqueuedAt: 1000,
      updatedBy: "coordinator",
    });
    const reprioritized = ok(
      root,
      "schedule",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--priority",
      "normal",
    );
    expect(reprioritized.enqueuedAt).toBe(1000);
    expect(reprioritized.dependsOn).toEqual(dependencies);
    expect(ok(root, "board").tasks[0].scheduling).toEqual(reprioritized);
    expect(ok(root, "brief").tasks[0].scheduling).toEqual(reprioritized);
    expect(
      cli(
        root,
        "schedule",
        "--agent",
        "coordinator",
        "--task",
        "P1-01",
        "--priority",
        "low",
        "--enqueued-at",
        "2000",
      ).error,
    ).toContain("enqueue time is immutable");
    expect(ok(root, "board").tasks[0].scheduling).toEqual(reprioritized);
    for (const agent of ["B", "C", "D", "E", "F", "reviewer", "visual"]) {
      expect(
        cli(
          root,
          "schedule",
          "--agent",
          agent,
          "--task",
          "P1-01",
          "--priority",
          "urgent-operational",
        ).code,
      ).toBe(1);
    }
  });
});

it("pins ready dependencies and refuses malformed or over-authoritative scheduling input", async () => {
  await fixture(({ root }) => {
    const base = git(root, "rev-parse", "HEAD");
    assign(root);
    const args = [
      "schedule",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--priority",
      "normal",
    ];
    const valid = [{ taskId: "P1-02", require: "ready", commit: base }];
    const expected = ok(
      root,
      ...args,
      "--dependencies-json",
      JSON.stringify(valid),
    );
    for (const dependency of [
      { taskId: "P1-02", require: "ready", commit: null },
      { taskId: "P1-02", require: "ready", commit: "HEAD" },
      { taskId: "P1-02", require: "ready", commit: `--${base}` },
      { taskId: "P1-02", require: "accepted", commit: base, authorized: true },
      { taskId: "P1-01", require: "accepted", commit: null },
      { taskId: "../P1-02", require: "accepted", commit: null },
      { taskId: "P1-02", require: "working", commit: null },
      null,
    ])
      expect(
        cli(root, ...args, "--dependencies-json", JSON.stringify([dependency]))
          .code,
      ).toBe(1);
    for (const invalid of [{}, [valid[0], valid[0]], Array(65).fill(valid[0])])
      expect(
        cli(root, ...args, "--dependencies-json", JSON.stringify(invalid)).code,
      ).toBe(1);
    expect(cli(root, ...args, "--updated-by", "operator").error).toContain(
      "Unknown schedule option",
    );
    expect(ok(root, "board").tasks[0].scheduling).toEqual(expected);
  });
});

it("requires committed task cards and leaves scheduling absent until explicitly published", async () => {
  await fixture(({ root }) => {
    assign(root);
    expect(ok(root, "board").tasks[0].scheduling).toBeNull();
    expect(
      cli(
        root,
        "schedule",
        "--agent",
        "coordinator",
        "--task",
        "P1-99",
        "--priority",
        "normal",
      ).code,
    ).toBe(1);
    expect(
      cli(
        root,
        "schedule",
        "--agent",
        "coordinator",
        "--task",
        "P1-01",
        "--priority",
        "invented",
      ).error,
    ).toContain("Unknown scheduling priority");
    for (const timestamp of ["NaN", "-1", "1.2", `${Date.now() + 3600000}`])
      expect(
        cli(
          root,
          "schedule",
          "--agent",
          "coordinator",
          "--task",
          "P1-01",
          "--priority",
          "normal",
          "--enqueued-at",
          timestamp,
        ).code,
      ).toBe(1);
    const assignment = ok(root, "board").tasks[0].assignment;
    const metadata = ok(
      root,
      "schedule",
      "--agent",
      "coordinator",
      "--task",
      "P1-01",
      "--priority",
      "normal",
    );
    expect(metadata.enqueuedAt).toBe(Date.parse(assignment.at));
    expect(metadata.dependsOn).toEqual([]);
    expect(metadata.reviewOf).toBeNull();
  });
});

it("refuses known path overlap across lanes while permitting unknown legacy scopes", async () => {
  await fixture(({ root }) => {
    writeFileSync(
      join(root, "tasks/P1-02.md"),
      "Owner lane: C.\nAllowed paths: synthetic/**.\n",
    );
    git(root, "add", ".");
    git(root, "commit", "-qm", "test: declare disjoint lane fixture");
    scope(root, "P1-01", ["shared"]);
    scope(root, "P1-02", ["shared/child"]);
    assign(root);
    const assignC = [
      "assign",
      "--agent",
      "coordinator",
      "--task",
      "P1-02",
      "--owner",
      "C",
      "--ref",
      "HEAD",
      "--text",
      "Synthetic C assignment",
    ];
    expect(cli(root, ...assignC).error).toContain("scopes overlap with P1-01");
    scope(root, "P1-02", ["separate"]);
    ok(root, ...assignC);
    expect(
      cli(
        root,
        "scope",
        "--agent",
        "coordinator",
        "--task",
        "P1-02",
        "--paths-json",
        '["shared"]',
      ).error,
    ).toContain("scopes overlap with P1-01");
  });
  await fixture(({ root }) => {
    writeFileSync(join(root, "tasks/P1-02.md"), "Owner lane: C.\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "test: retain legacy scope fixture");
    assign(root);
    expect(
      ok(
        root,
        "assign",
        "--agent",
        "coordinator",
        "--task",
        "P1-02",
        "--owner",
        "C",
        "--ref",
        "HEAD",
        "--text",
        "Legacy unknown scope retains protocol ownership",
      ).owner,
    ).toBe("C");
  });
});

it("ignores inherited repository selectors for coordination Git commands", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    const result = spawnSync(process.execPath, [script, ...claim], {
      cwd: b,
      env: { ...env, GIT_DIR: join(root, ".git"), GIT_WORK_TREE: root },
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const claimed = JSON.parse(result.stdout);
    expect(claimed.worktree).toBe(b);
    expect(claimed.branch).toBe("worker-B");
  });
});

it("respects a live board mutation owner and recovers a killed lock holder", async () => {
  await fixture(async ({ root }) => {
    const store = ok(root, "init").store;
    const lock = join(store, "board-mutation.lock");
    const module = new URL("../process-lock.ts", import.meta.url).href;
    const hold = async () => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { withProcessLock } from ${JSON.stringify(module)}; await withProcessLock(${JSON.stringify(lock)}, async () => { console.log("LOCKED"); await new Promise(resolve => process.stdin.once("data", resolve)); process.stdin.destroy(); });`,
        ],
        { cwd: root, env },
      );
      const closed = new Promise<number | null>((resolve) =>
        child.once("close", resolve),
      );
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => resolve());
        child.once("error", reject);
      });
      return { child, closed };
    };
    const live = await hold();
    try {
      let completed = false;
      const command = race(
        root,
        "scope",
        "--agent",
        "coordinator",
        "--task",
        "P1-01",
        "--paths-json",
        '["first"]',
      ).then((result) => {
        completed = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(completed).toBe(false);
      expect(readFileSync(lock, "utf8")).toContain(String(live.child.pid));
      live.child.stdin.write("release");
      expect(await live.closed).toBe(0);
      expect((await command).code).toBe(0);
    } finally {
      live.child.kill("SIGKILL");
    }
    const dead = await hold();
    dead.child.kill("SIGKILL");
    await dead.closed;
    expect(readFileSync(lock, "utf8")).toContain(String(dead.child.pid));
    expect(
      ok(
        root,
        "scope",
        "--agent",
        "coordinator",
        "--task",
        "P1-01",
        "--paths-json",
        '["second"]',
      ).paths,
    ).toEqual(["second"]);
  });
});

it("refuses guarded verbs under a supervised child when control state is unreachable", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    const supervised = (extra: Record<string, string>) => {
      const result = spawnSync(process.execPath, [script, ...claim], {
        cwd: b,
        env: { ...env, CREWPLANE_HEADLESS_LANE: "B", ...extra },
        encoding: "utf8",
      });
      return { code: result.status, error: result.stderr };
    };
    // A child that changed the state base cannot find the supervisor's state.
    const moved = supervised({ CREWPLANE_STATE_DIR: join(root, "nowhere") });
    expect(moved.code).toBe(1);
    expect(moved.error).toContain("control state is unavailable");
    // Present directory, no state file yet: still refused for a supervised child.
    const control = controlDirectory(realpathSync(root));
    mkdirSync(control, { recursive: true, mode: 0o700 });
    expect(supervised({}).error).toContain("control state is unavailable");
    // With state, the guard evaluates normally and the claim succeeds.
    writeFileSync(join(control, "state.json"), JSON.stringify({ records: {} }));
    expect(supervised({}).code).toBe(0);
  });
});

it("names an unreadable record and submits nothing when the board cannot be read", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(b, ...claim);
    const { store } = ok(root, "init");
    const name = "00000000-0000-4000-8000-000000000001.json";
    const bad = join(store, "messages", name);
    for (const content of ['{"id":', "{}"]) {
      writeFileSync(bad, content);
      const result = cli(root, "board");
      expect(result.code).toBe(1);
      expect(result.error).toContain(`board record messages/${name}`);
      // The operator is told where it is; a supervised agent is not.
      expect(result.error).toContain(`inspect it: ${bad}. Restore it`);
      const agent = spawnSync(process.execPath, [script, "board"], {
        cwd: root,
        env: { ...env, CREWPLANE_HEADLESS_LANE: "B" },
        encoding: "utf8",
      });
      expect(agent.stderr).toMatch(/inspect it\n$/);
      expect(agent.stderr).not.toContain(store);
    }
    expect(cli(b, ...ready).code).toBe(1);
    unlinkSync(bad);
    expect(ok(root, "board").tasks[0].status).toBeNull();
    writeFileSync(join(store, "tasks/P1-01/claim.json"), "{");
    expect(cli(root, "brief").error).toContain("tasks/P1-01/claim.json");
  });
});

it.skipIf(process.platform === "win32")(
  "never blocks on a FIFO in the board and still follows symlinks",
  async () => {
    await fixture(({ root, dir }) => {
      const { store } = ok(root, "init");
      const name = "00000000-0000-4000-8000-000000000002";
      const path = join(store, "messages", `${name}.json`);
      execFileSync("mkfifo", [path]);
      const blocked = spawnSync(process.execPath, [script, "board"], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(blocked.status).toBe(1);
      expect(blocked.stderr).toContain(`messages/${name}.json`);
      expect(blocked.stderr).toContain("not a regular file");
      unlinkSync(path);
      const target = join(dir, "message.json");
      writeFileSync(
        target,
        JSON.stringify({ id: name, at: "2026-11-08T00:00:00.000Z" }),
      );
      symlinkSync(target, path);
      expect(ok(root, "board").messages).toHaveLength(1);
    });
  },
);

it("refuses a supervised agent that names another one, except to read", async () => {
  await fixture(({ root }) => {
    const child = (...args: string[]) =>
      spawnSync(process.execPath, [script, ...args], {
        cwd: root,
        env: { ...env, CREWPLANE_HEADLESS_LANE: "B" },
        encoding: "utf8",
      });
    const send = ["--to", "all", "--kind", "update", "--text", "hello"];
    const forged = child("send", "--agent", "coordinator", ...send);
    expect(forged.status).toBe(1);
    expect(forged.stderr).toContain("B cannot act as coordinator");
    expect(child("send", "--agent", "B", ...send).status).toBe(0);
    expect(child("inbox", "--agent", "coordinator").status).toBe(0);
    expect(child("board").status).toBe(0);
  });
});

it("warns about unmet dependencies on claim without storing the warning", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    ok(
      root,
      ...["schedule", "--agent", "coordinator", "--task", "P1-01"],
      ...["--priority", "normal", "--dependencies-json"],
      '[{"taskId":"P1-02","require":"accepted"}]',
    );
    expect(ok(b, ...claim).warnings).toEqual([
      "Published dependencies are not satisfied: P1-02 (accepted)",
    ]);
    expect(ok(root, "board").tasks[0].claim).not.toHaveProperty("warnings");
  });
});

it("warns about changes outside the published scope at ready and accept", async () => {
  await fixture(({ root, b }) => {
    assign(root);
    scope(root, "P1-01", ["src/feature"]);
    ok(b, ...claim);
    expect(submit(b, "src/feature/a.txt", "in\n")).not.toHaveProperty(
      "warnings",
    );
    revisionRequest(root);
    ok(b, ...working);
    const warnings = [
      "Changed paths outside the published scope: src/feature-other.txt",
    ];
    const status = submit(b, "src/feature-other.txt", "out\n");
    expect(status.warnings).toEqual(warnings);
    git(root, "merge", "-q", "--ff-only", status.commit);
    expect(ok(root, ...accept).warnings).toEqual(warnings);
    const [stored] = ok(root, "board").tasks;
    expect(stored.status).not.toHaveProperty("warnings");
    expect(stored.accepted).not.toHaveProperty("warnings");
  });
});

it("explains common mistakes without raw internal errors", async () => {
  await fixture(({ root, b }) => {
    expect(cli(b, ...claim).error).toBe("agents: Task P1-01 is not assigned\n");
    assign(root);
    expect(cli(b, ...ready).error).toContain("Task P1-01 is not claimed");
    expect(cli(root, ...accept).error).toContain("Task must be ready");
    ok(b, ...claim);
    expect(cli(b, ...claim).error).toBe(
      "agents: Record already exists; inspect board/claim before retrying\n",
    );
    for (const extra of [[], ["--paths-json", "src/feature"]])
      expect(
        cli(
          root,
          ...["scope", "--agent", "coordinator", "--task", "P1-01"],
          ...extra,
        ).error,
      ).toContain("--paths-json requires a JSON array");
  });
});

it("reads --file from the directory the command runs in", async () => {
  await fixture(({ root }) => {
    const sub = join(root, "docs");
    mkdirSync(sub);
    writeFileSync(join(root, "note.md"), "from the root\n");
    writeFileSync(join(sub, "note.md"), "from the subdirectory\n");
    const send = (cwd: string, file: string) =>
      cli(
        cwd,
        ...["send", "--agent", "coordinator", "--to", "B", "--kind", "update"],
        ...["--file", file],
      );
    const sent = (cwd: string, file: string) =>
      JSON.parse(send(cwd, file).output).text;
    expect(sent(sub, "note.md")).toBe("from the subdirectory\n");
    expect(sent(sub, "../note.md")).toBe("from the root\n");
    expect(sent(root, "note.md")).toBe("from the root\n");
    const missing = send(sub, "absent.md");
    expect(missing.code).toBe(1);
    expect(missing.error).toContain('Cannot read --file "absent.md" (ENOENT)');
    expect(missing.error).not.toContain(root);
  });
});

it("names the option that is missing", async () => {
  await fixture(({ root }) => {
    const coordinator = ["--agent", "coordinator"];
    for (const [args, message] of [
      [["inbox"], "agents inbox needs --agent ID"],
      [["claim"], "agents claim needs --agent ID"],
      [["claim", "--agent", "B"], "agents claim needs --task ID"],
      [["prompt"], "crewplane agents prompt AGENT"],
      [["assign", ...coordinator], "agents assign needs --task ID"],
      [
        ["assign", ...coordinator, "--task", "P1-01"],
        "agents assign needs --owner ID",
      ],
      [["send", ...coordinator], "agents send needs --to RECIPIENT"],
      [["bogus"], "run crewplane agents help for the list"],
      // A value that is there but wrong is still described as such.
      [["claim", "--agent", "../x"], "safe configured identifier"],
      [["claim", "--agent", "B", "--task", "a/b"], "task-card ID"],
    ] as const) {
      const result = cli(root, ...args);
      expect(result.code).toBe(1);
      expect(result.error).toContain(message);
    }
  });
});
