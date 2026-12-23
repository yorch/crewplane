import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withProcessLock } from "../process-lock.ts";
import { createTraceStore, nativeTrace } from "./operational-traces.ts";

const run = (n = 1) => `179410000000${n}-00000000-0000-4000-8000-000000000001`;
it("projects both native adapters without collecting reasoning, credentials or arbitrary tool payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-traces-"));
  try {
    const store = await createTraceStore(root);
    const writer = await store.begin({
      runId: run(),
      lane: "coordinator",
      task: "P1-08",
      harness: "codex",
    });
    await writer.emit({ kind: "started" });
    const reasoning = nativeTrace("codex", {
      type: "item.completed",
      item: {
        type: "reasoning",
        text: "PRIVATE_THOUGHT password=synthetic-secret",
      },
    });
    expect(reasoning).toEqual([]);
    for (const event of nativeTrace("codex", {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: "echo AUTHORIZATION=private",
        aggregated_output: "sensitive mail body",
        exit_code: 1,
      },
    }))
      await writer.emit(event);
    for (const event of nativeTrace("pi", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "PRIVATE_THOUGHT" },
          { type: "text", text: "cookie=private token=secret" },
        ],
        model: "synthetic",
        provider: "fixture",
        thinkingLevel: "high",
        usage: { input: 10, output: 2 },
      },
    }))
      await writer.emit(event);
    await writer.finish("finished", "waiting");
    const tail = await store.tail(run());
    const text = JSON.stringify(tail);
    for (const secret of [
      "PRIVATE_THOUGHT",
      "private",
      "secret",
      "AUTHORIZATION",
      "mail body",
    ])
      expect(text).not.toContain(secret);
    expect(
      tail.events.some(
        (e) => e.kind === "tool-finish" && e.status === "failed",
      ),
    ).toBe(true);
    expect(
      tail.events.some(
        (e) => e.model === "fixture/synthetic" && e.effort === "high",
      ),
    ).toBe(true);
    for (const name of await readdir(root))
      expect((await stat(join(root, name))).mode & 0o777).toBe(0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("projects Claude and OpenCode metadata without payloads and keeps harness-specific sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-traces-"));
  try {
    const store = await createTraceStore(root);
    const uuid = "00000000-0000-4000-8000-000000000001";
    const claude = await store.begin({
      runId: run(2),
      lane: "coordinator",
      task: "P1-08",
      harness: "claude",
    });
    await claude.emit({ kind: "started" });
    for (const event of nativeTrace("claude", {
      type: "system",
      subtype: "init",
      session_id: uuid,
      cwd: "/synthetic",
      model: "claude-opus-5-5",
    }))
      await claude.emit(event);
    for (const event of nativeTrace("claude", {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "echo AUTHORIZATION=private" },
          },
          { type: "text", text: "private assistant reply" },
        ],
      },
    }))
      await claude.emit(event);
    for (const event of nativeTrace("claude", {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            is_error: false,
            content: "private tool output",
          },
        ],
      },
    }))
      await claude.emit(event);
    for (const event of nativeTrace("claude", {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: uuid,
      usage: { input_tokens: 2, output_tokens: 75 },
    }))
      await claude.emit(event);
    claude.session(uuid);
    await claude.finish("finished", "waiting");
    const open = await store.begin({
      runId: run(3),
      lane: "coordinator",
      task: "P1-08",
      harness: "opencode",
    });
    const session = "ses_00000000000000000000000000";
    await open.emit({ kind: "started" });
    for (const event of nativeTrace("opencode", {
      type: "step_start",
      sessionID: session,
      part: { type: "step-start" },
    }))
      await open.emit(event);
    for (const event of nativeTrace("opencode", {
      type: "tool_use",
      sessionID: session,
      part: {
        tool: "shell",
        state: {
          status: "completed",
          input: { command: "echo AUTHORIZATION=private" },
          output: "private tool output",
        },
      },
    }))
      await open.emit(event);
    for (const event of nativeTrace("opencode", {
      type: "text",
      sessionID: session,
      part: { type: "text", text: "private assistant reply" },
    }))
      await open.emit(event);
    for (const event of nativeTrace("opencode", {
      type: "step_finish",
      sessionID: session,
      part: { reason: "stop", tokens: { input: 4, output: 5 } },
    }))
      await open.emit(event);
    open.session(session);
    await open.finish("finished", "ready");
    const claudeTail = await store.tail(run(2));
    const openTail = await store.tail(run(3));
    expect(claudeTail.meta.sessionId).toBe(uuid);
    expect(openTail.meta.sessionId).toBe(session);
    expect(
      claudeTail.events.some(
        (e) => e.kind === "tool-start" && e.tool === "bash",
      ),
    ).toBe(true);
    expect(
      claudeTail.events.some(
        (e) => e.kind === "tool-finish" && e.status === "succeeded",
      ),
    ).toBe(true);
    expect(
      openTail.events.some(
        (e) => e.kind === "tool-finish" && e.tool === "bash",
      ),
    ).toBe(true);
    expect(
      openTail.events.some((e) => e.kind === "usage" && e.inputTokens === 4),
    ).toBe(true);
    for (const text of [JSON.stringify(claudeTail), JSON.stringify(openTail)])
      for (const secret of [
        "AUTHORIZATION",
        "private assistant reply",
        "private tool output",
      ])
        expect(text).not.toContain(secret);
    const listed = await store.list({ harness: "opencode" });
    expect(listed.runs.map((r) => r.runId)).toEqual([run(3)]);
    const claudeOnly = await store.list({ harness: "claude" });
    expect(claudeOnly.runs.map((r) => r.runId)).toEqual([run(2)]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("keeps partial active tails, caps events and prunes bounded finished runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-traces-"));
  try {
    const store = await createTraceStore(root, { maxEvents: 2, maxRuns: 1 });
    const writer = await store.begin({
      runId: run(),
      lane: "visual",
      task: "P1-07",
      harness: "pi",
    });
    await writer.emit({ kind: "started" });
    expect((await store.tail(run())).meta.status).toBe("running");
    await writer.emit({ kind: "omitted", channel: "stderr" });
    await writer.emit({ kind: "assistant" });
    await writer.finish("finished", "ready");
    expect((await store.tail(run())).meta.truncated).toBe(true);
    expect((await store.tail(run())).events).toHaveLength(2);
    await store.begin({
      runId: run(2),
      lane: "visual",
      task: "P1-07",
      harness: "pi",
    });
    expect((await store.list()).runs.map((r) => r.runId)).toEqual([run(2)]);
    await expect(store.tail(run())).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("rejects traversal/symlink reads and safely reports corrupted/oversize partial input", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-traces-"));
  const foreign = join(tmpdir(), `relay-foreign-${Date.now()}`);
  try {
    const store = await createTraceStore(root);
    await expect(store.tail("../secret")).rejects.toThrow();
    await writeFile(foreign, "never-read-private");
    await symlink(foreign, join(root, `${run()}.meta.json`));
    await expect(store.tail(run())).rejects.toThrow();
    const w = await store.begin({
      runId: run(2),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    await w.emit({ kind: "started" });
    const path = join(root, `${run(2)}.events.jsonl`);
    const prior = await readFile(path, "utf8");
    await writeFile(
      path,
      prior +
        '{"partial":\n' +
        JSON.stringify({
          sequence: 2,
          at: new Date().toISOString(),
          kind: "assistant",
          message: "raw-secret",
          model: "sk-private",
        }) +
        "\n" +
        "X".repeat(5000) +
        "\n",
    );
    const tail = await store.tail(run(2));
    expect(tail.incomplete).toBe(true);
    expect(JSON.stringify(tail)).not.toContain("raw-secret");
    expect(JSON.stringify(tail)).not.toContain("sk-private");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(foreign, { force: true });
  }
});

it("reconciles abandoned running traces after restart so retention cannot strand new runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-trace-recovery-"));
  try {
    const original = await createTraceStore(root, { maxRuns: 1 });
    const writer = await original.begin({
      runId: run(),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    await writer.emit({ kind: "started" });
    await writeFile(join(root, `${run()}.meta.tmp`), "partial-crash", {
      mode: 0o600,
    });
    const recovered = await createTraceStore(root, { maxRuns: 1 });
    expect(await recovered.reconcile([])).toEqual({
      reconciled: 1,
      incomplete: false,
    });
    const partial = await recovered.tail(run());
    expect(partial.meta).toMatchObject({ status: "paused", finalState: null });
    expect(partial.events.map((event) => event.kind)).toEqual(["started"]);
    expect((await stat(join(root, `${run()}.meta.json`))).mode & 0o777).toBe(
      0o600,
    );
    expect(await recovered.reconcile([])).toEqual({
      reconciled: 0,
      incomplete: false,
    });
    await recovered.begin({
      runId: run(2),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    expect((await recovered.list()).runs.map((meta) => meta.runId)).toEqual([
      run(2),
    ]);
    await expect(recovered.reconcile(["../foreign"])).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("protects active runs and recovers a private first-rename crash without following temporary symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-trace-partial-recovery-"));
  try {
    const store = await createTraceStore(root);
    for (const id of [run(), run(2), run(3)]) {
      const writer = await store.begin({
        runId: id,
        lane: "coordinator",
        task: null,
        harness: "codex",
      });
      await writer.emit({ kind: "started" });
    }
    const active = join(root, `${run()}.meta.tmp`);
    await writeFile(active, "active-writer-temporary", { mode: 0o600 });
    await rename(
      join(root, `${run(2)}.meta.json`),
      join(root, `${run(2)}.meta.tmp`),
    );
    const foreign = join(root, "foreign-file");
    await writeFile(foreign, "PRIVATE_SENTINEL", { mode: 0o600 });
    await symlink(foreign, join(root, `${run(3)}.meta.tmp`));
    await symlink(foreign, join(root, `${run(4)}.meta.json`));
    expect(await store.reconcile([run()])).toEqual({
      reconciled: 2,
      incomplete: true,
    });
    expect((await store.tail(run())).meta.status).toBe("running");
    expect(await readFile(active, "utf8")).toBe("active-writer-temporary");
    for (const id of [run(2), run(3)])
      expect((await store.tail(id)).meta).toMatchObject({
        status: "paused",
        finalState: null,
      });
    expect(await readFile(foreign, "utf8")).toBe("PRIVATE_SENTINEL");
    await expect(store.tail(run(4))).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("serializes concurrent emit reservations and finalization against retention", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-concurrent-"));
  try {
    const store = await createTraceStore(root, {
      maxTotalBytes: 17000,
      maxRuns: 2,
    });
    const first = await store.begin({
      runId: run(1),
      lane: "impl",
      task: "CP-06",
      harness: "codex",
    });
    const secondStore = await createTraceStore(root, {
      maxTotalBytes: 17000,
      maxRuns: 2,
    });
    const second = await secondStore.begin({
      runId: run(2),
      lane: "reviewer",
      task: "CP-06",
      harness: "codex",
    });
    await Promise.all(
      Array.from({ length: 8 }, () => [
        first.emit({ kind: "usage" }),
        second.emit({ kind: "usage" }),
      ]).flat(),
    );
    const entries = (await store.list()).runs;
    expect(
      entries.reduce((sum, meta) => sum + meta.bytes + 8192, 0),
    ).toBeLessThanOrEqual(17000);
    await Promise.all([
      first.finish("finished", "ready"),
      second.finish("finished", "ready"),
    ]);
    expect(
      (await store.list()).runs.every((meta) => meta.status === "finished"),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("classifies failed codex items and routes pi tool names through the allowlist", () => {
  const finished = (item: Record<string, unknown>) =>
    nativeTrace("codex", { type: "item.completed", item })[0]?.status;
  expect(finished({ type: "mcp_tool_call", status: "failed" })).toBe("failed");
  expect(finished({ type: "file_change", status: "declined" })).toBe("failed");
  expect(finished({ type: "file_change", status: "completed" })).toBe(
    "succeeded",
  );
  expect(
    nativeTrace("pi", { type: "tool_execution_start", toolName: "Bash" })[0]
      ?.tool,
  ).toBe("bash");
  expect(
    nativeTrace("pi", {
      type: "tool_execution_start",
      toolName: "PRIVATE_TOOL_NAME",
    })[0]?.tool,
  ).toBe("other-tool");
});

it("recovers publishJson temporaries, pages without a false cursor and records pause as non-error", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-traces-tmp-"));
  try {
    const store = await createTraceStore(root);
    const writer = await store.begin({
      runId: run(),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    await writer.emit({ kind: "started" });
    const tmp = `${run()}.meta.json.12345678-1234-4234-8234-123456789abc.tmp`;
    await rename(join(root, `${run()}.meta.json`), join(root, tmp));
    const recovered = await createTraceStore(root);
    expect(await recovered.reconcile([])).toEqual({
      reconciled: 1,
      incomplete: false,
    });
    expect((await readdir(root)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect((await recovered.tail(run())).meta.status).toBe("paused");
    const second = await recovered.begin({
      runId: run(2),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    await second.finish("paused", null);
    const events = (await recovered.tail(run(2))).events;
    expect(events.map((e) => e.kind)).toEqual(["paused"]);
    expect(events[0]?.message).not.toMatch(/failed/);
    const third = await recovered.begin({
      runId: run(3),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    await third.finish("paused", null, { failure: true });
    expect((await recovered.tail(run(3))).events.map((e) => e.kind)).toEqual([
      "error",
    ]);
    expect((await recovered.tail(run(3))).meta.status).toBe("paused");
    const exact = await recovered.list({ limit: 3 });
    expect(exact.runs).toHaveLength(3);
    expect(exact.nextCursor).toBeNull();
    const first = await recovered.list({ limit: 1 });
    expect(first.nextCursor).toBe(first.runs[0]?.runId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("drops events past the cap without waiting for the store lock and counts them at finish", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-traces-"));
  try {
    const store = await createTraceStore(root, { maxEvents: 2 });
    const writer = await store.begin({
      runId: run(),
      lane: "visual",
      task: "P1-07",
      harness: "pi",
    });
    for (let i = 0; i < 3; i++) await writer.emit({ kind: "assistant" });
    expect((await store.tail(run())).meta.truncated).toBe(true);
    // While another writer holds the store lock, dropped events must not queue
    // behind it.
    await withProcessLock(`${await realpath(root)}.lock`, async () => {
      for (let i = 0; i < 50; i++) await writer.emit({ kind: "assistant" });
    });
    await writer.finish("finished", "ready");
    const { meta, events } = await store.tail(run());
    expect(events).toHaveLength(2);
    // 1 first drop + 50 + the closing event.
    expect(meta.omitted).toBe(52);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}.lock`, { force: true });
  }
}, 8000);

it("never blocks on a FIFO planted as a trace file", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "relay-traces-")));
  const planted = join(root, `${run(2)}.meta.json`);
  const events = join(root, `${run(1)}.events.jsonl`);
  let reader: Awaited<ReturnType<typeof open>> | undefined;
  try {
    execFileSync("mkfifo", [planted]);
    const store = await createTraceStore(root);
    const writer = await store.begin({
      runId: run(1),
      lane: "coordinator",
      task: null,
      harness: "codex",
    });
    await writer.emit({ kind: "started" });
    expect(await store.list()).toMatchObject({
      runs: [{ runId: run(1) }],
      incomplete: true,
    });
    expect(await store.reconcile([])).toEqual({
      reconciled: 1,
      incomplete: true,
    });
    await rm(events);
    execFileSync("mkfifo", [events]);
    await expect(store.tail(run(1))).rejects.toThrow();
    await expect(writer.emit({ kind: "assistant" })).rejects.toMatchObject({
      code: "ENXIO",
    });
    // With a reader the open succeeds, and the file is still refused.
    reader = await open(events, constants.O_RDONLY | constants.O_NONBLOCK);
    await expect(writer.emit({ kind: "assistant" })).rejects.toThrow(
      "not a regular file",
    );
  } finally {
    await reader?.close();
    // Release a reader or writer that did block, so a failure cannot hang.
    for (const path of [planted, events])
      await open(path, constants.O_RDWR | constants.O_NONBLOCK).then(
        (handle) => handle.close(),
        () => undefined,
      );
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("keeps how a run ended, and reads traces that do not say it", async () => {
  const root = await mkdtemp(join(tmpdir(), "crewplane-trace-outcome-"));
  try {
    const store = await createTraceStore(root);
    const id = (n: number) =>
      `179410000000${n}-00000000-0000-4000-8000-000000000001`;
    const begin = (n: number) =>
      store.begin({ runId: id(n), lane: "a", task: null, harness: "codex" });
    await (await begin(1)).finish("paused", null, { outcome: "cancelled" });
    await (await begin(2)).finish("paused", null);
    const file = join(root, `${id(2)}.meta.json`);
    const old = JSON.parse(await readFile(file, "utf8"));
    expect(old).not.toHaveProperty("outcome");
    expect((await store.tail(id(2))).meta).not.toHaveProperty("outcome");
    await writeFile(file, JSON.stringify({ ...old, outcome: "<script>" }));
    const { runs } = await store.list();
    expect(runs.map((run) => run.outcome)).toEqual([undefined, "cancelled"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
