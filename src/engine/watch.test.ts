import { execFileSync, spawn, spawnSync } from "node:child_process";
import { constants } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { processIdentity } from "../liveness.ts";
import { monitorStatus, type snapshot } from "./dashboard.ts";
import { acquire, poll, run, summarize } from "./watch.ts";

const settings = {
  intervalSeconds: 30,
  staleMinutes: 20,
  unansweredMinutes: 5,
};
const time = new Date("2026-11-07T12:30:00Z");
it("distinguishes unanswered/stale/blocked/review/unclaimed observations without changing ownership", () => {
  const task = (
    id: string,
    state: string | null,
    claim = true,
    accepted = false,
  ) => ({
    id,
    live: {
      assignment: { owner: "B", at: "2026-11-07T12:00:00Z" },
      claim: claim ? {} : null,
      status: state ? { state, at: "2026-11-07T12:00:00Z" } : null,
      accepted: accepted ? {} : null,
    },
  });
  const data = {
    tasks: [
      task("P1-01", "working"),
      task("P1-02", "blocked"),
      task("P1-03", "ready"),
      task("P1-04", null, false),
      task("P1-05", "working", true, true),
    ],
    messages: [{ id: "m" }],
    unanswered: [
      {
        id: "m",
        to: "coordinator",
        from: "B",
        kind: "question",
        task: "P1-01",
        at: "2026-11-07T12:00:00Z",
      },
    ],
    milestoneStatus: "M1 open",
  };
  const original = JSON.stringify(data);
  const result = summarize(
    data as unknown as Awaited<ReturnType<typeof snapshot>>,
    settings,
    time,
  );
  expect(result.messageCount).toBe(1);
  expect(result.unansweredCount).toBe(1);
  expect(result.alerts.map((a) => a.kind)).toEqual([
    "stale",
    "blocked",
    "review",
    "unclaimed",
    "overdue-answer",
  ]);
  expect(result.activeTasks).toHaveLength(4);
  expect(result.alerts.find((a) => a.kind === "review")?.agent).toBe(
    "coordinator",
  );
  expect(JSON.stringify(data)).toBe(original);
});

it("shares one lock, safely recovers a dead owner and does not release a successor's lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-lock-"));
  try {
    const release = await acquire(directory);
    await expect(acquire(directory)).rejects.toThrow("already owns");
    await release();
    const deadPid = Number(
      execFileSync(process.execPath, ["-e", "console.log(process.pid)"], {
        encoding: "utf8",
      }),
    );
    await writeFile(
      join(directory, "watcher.lock"),
      JSON.stringify({ pid: deadPid, token: "dead" }),
    );
    const releaseRecovered = await acquire(directory);
    await writeFile(
      join(directory, "watcher.lock"),
      JSON.stringify({ pid: process.pid, token: "successor" }),
    );
    await releaseRecovered();
    expect(
      JSON.parse(await readFile(join(directory, "watcher.lock"), "utf8")).token,
    ).toBe("successor");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("never takes over a lock that names its own PID, which another container may hold", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-samepid-"));
  try {
    const path = join(directory, "watcher.lock");
    await writeFile(
      path,
      JSON.stringify({ pid: process.pid, token: "before-restart" }),
    );
    await expect(acquire(directory)).rejects.toThrow(
      /already owns.*another container.*watcher\.lock/,
    );
    expect(JSON.parse(await readFile(path, "utf8")).token).toBe(
      "before-restart",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("records changes once, recovers read errors and stops cleanly without board writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-watch-board-"));
  const oldStore = process.env.CREWPLANE_COORD_DIR;
  process.env.CREWPLANE_COORD_DIR = "";
  const cli = fileURLToPath(new URL("./agents.mjs", import.meta.url));
  const command = (...args: string[]) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, CREWPLANE_COORD_DIR: "" },
      encoding: "utf8",
    });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  try {
    await mkdir(join(root, "tasks"), { recursive: true });
    await writeFile(join(root, "STATUS.md"), "M0 complete; M1 open");
    await writeFile(
      join(root, "tasks/P1-01.md"),
      "# P1-01 — Synthetic\nOwner lane: B. Status: queued\n",
    );
    git("init", "-q", "--initial-branch=main");
    git("config", "user.name", "Synthetic Test");
    git("config", "user.email", "test@example.invalid");
    git("add", ".");
    git("commit", "-qm", "test: prepare watcher fixture");
    const { store } = JSON.parse(command("init"));
    const directory = join(store, "monitor");
    const release = await acquire(directory);
    expect((await poll(root, directory, settings, time)).changed).toBe(true);
    expect(
      (await poll(root, directory, settings, new Date(time.getTime() + 30000)))
        .changed,
    ).toBe(false);
    expect(await readdir(join(directory, "events"))).toHaveLength(1);
    const question = JSON.parse(
      command(
        "send",
        "--agent",
        "B",
        "--to",
        "coordinator",
        "--kind",
        "question",
        "--text",
        "Synthetic question $(never execute)",
      ),
    );
    const changed = await poll(root, directory, settings, new Date());
    expect(changed.changed).toBe(true);
    expect(changed.observation.messageCount).toBe(1);
    expect(changed.observation.alerts[0]?.kind).toBe("needs-answer");
    const events = await readdir(join(directory, "events"));
    const newest = JSON.parse(
      await readFile(
        join(directory, "events", events.sort().at(-1) ?? ""),
        "utf8",
      ),
    );
    expect(newest.newMessageIds).toEqual([question.id]);
    expect(JSON.stringify(newest)).not.toContain("never execute");
    expect((await stat(join(directory, "latest.json"))).mode & 0o777).toBe(
      0o600,
    );
    expect((await monitorStatus(store)).state).toBe("running");
    expect(
      (await monitorStatus(store, new Date(Date.now() + 120000))).state,
    ).toBe("stale");
    command(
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
      "Synthetic answer",
    );
    expect((await poll(root, directory)).observation.unansweredCount).toBe(0);
    await release();
    await run(root, directory, settings, true, new AbortController().signal);
    expect((await monitorStatus(store)).state).toBe("stopped");
    expect(await readdir(directory)).not.toContain("watcher.lock");
    const controller = new AbortController();
    const watching = run(
      root,
      directory,
      { ...settings, intervalSeconds: 1 },
      false,
      controller.signal,
    );
    const until = async (check: () => Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (!(await check())) {
        if (Date.now() > deadline)
          throw new Error("Watcher transition timed out");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    try {
      await until(async () => (await monitorStatus(store)).state === "running");
      await writeFile(
        join(store, "messages", `${question.id}.json`),
        "invalid synthetic JSON",
      );
      await until(async () => (await monitorStatus(store)).state === "error");
      await writeFile(
        join(store, "messages", `${question.id}.json`),
        JSON.stringify(question),
      );
      await until(async () => (await monitorStatus(store)).state === "running");
    } finally {
      controller.abort();
      await watching;
    }
    expect((await monitorStatus(store)).state).toBe("stopped");
    expect(await readdir(directory)).not.toContain("watcher.lock");
    const board = JSON.parse(command("board"));
    expect(board.messages).toHaveLength(2);
    expect(board.tasks).toEqual([]);
    expect(board.unanswered).toEqual([]);
  } finally {
    if (oldStore === undefined) delete process.env.CREWPLANE_COORD_DIR;
    else process.env.CREWPLANE_COORD_DIR = oldStore;
    await rm(root, { recursive: true, force: true });
  }
});

it("treats a young empty lock as another starter's publication in progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-empty-"));
  try {
    const path = join(directory, "watcher.lock");
    await writeFile(path, "");
    setTimeout(() => {
      void writeFile(
        path,
        JSON.stringify({ pid: process.pid, token: "live-owner" }),
      );
    }, 200);
    await expect(acquire(directory)).rejects.toThrow("already owns");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("treats a young half-written lock as another starter's publication in progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-partial-"));
  try {
    const path = join(directory, "watcher.lock");
    // A reader can observe a non-empty prefix of the JSON before the writer finishes.
    await writeFile(path, '{"pid":');
    setTimeout(() => {
      void writeFile(
        path,
        JSON.stringify({ pid: process.pid, token: "live-owner" }),
      );
    }, 200);
    await expect(acquire(directory)).rejects.toThrow("already owns");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("still reports an old half-written lock for manual inspection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-oldpartial-"));
  try {
    const path = join(directory, "watcher.lock");
    await writeFile(path, '{"pid":');
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);
    await expect(acquire(directory)).rejects.toThrow("inspect it manually");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("reports torn locks and interrupted recovery with a clear manual-inspection error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-torn-"));
  try {
    await writeFile(join(directory, "watcher.lock"), "");
    const old = new Date(Date.now() - 60_000);
    await utimes(join(directory, "watcher.lock"), old, old);
    await expect(acquire(directory)).rejects.toThrow("inspect it manually");
    await writeFile(
      join(directory, "watcher.lock"),
      JSON.stringify({ pid: 2147483647, token: "dead" }),
    );
    await writeFile(join(directory, "recovery.lock"), "1");
    await expect(acquire(directory)).rejects.toThrow("inspect recovery.lock");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Release a reader that did block on a FIFO, so a failure cannot hang the run. */
const unblock = (path: string) =>
  open(path, constants.O_WRONLY | constants.O_NONBLOCK).then(
    (handle) => handle.close(),
    () => undefined,
  );

it("takes over a lock whose PID now belongs to another process, only on proof", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-reused-"));
  const path = join(directory, "watcher.lock");
  const other = spawn("sleep", ["60"], { stdio: "ignore" });
  const pid = other.pid as number;
  const lock = (identity?: string, owner = pid) =>
    writeFile(path, JSON.stringify({ pid: owner, token: "old", identity }));
  try {
    const now = processIdentity(pid) as string;
    const [scope = "", started] = now.split("|");
    const reused = [`${scope}|1`];
    if (process.platform === "linux") {
      const [os, boot] = scope.split("/");
      reused.push(`${os}/earlier/pid:[1]|${started}`);
      // The same boot but another PID namespace: another container may own it.
      await lock(`${os}/${boot}/pid:[1]|${started}`);
      await expect(acquire(directory)).rejects.toThrow("already owns");
    }
    await lock(now);
    await expect(acquire(directory)).rejects.toThrow("already owns");
    // An older release's lock has only the PID: refused, with a way to check.
    await lock();
    await expect(acquire(directory)).rejects.toThrow(
      new RegExp(`already owns.*ps -o lstart,command -p ${pid}.*watcher`),
    );
    for (const identity of reused) {
      await lock(identity);
      const release = await acquire(directory);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
        pid: process.pid,
        identity: processIdentity(process.pid),
      });
      await release();
    }
    // The same rule for a restart that happened to give us the owner's PID.
    await lock(`${scope}|1`, process.pid);
    await (await acquire(directory))();
    expect(await readdir(directory)).toEqual([]);
  } finally {
    other.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
});

it("leaves no lock behind when it cannot be written", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-watch-full-"));
  try {
    // A zero file-size limit fails the write as a full disk does.
    const result = spawnSync(
      "bash",
      [
        "-c",
        'trap "" XFSZ; ulimit -f 0; exec "$0" --input-type=module -e "$1" "$2"',
        process.execPath,
        `const { acquire } = await import(${JSON.stringify(new URL("./watch.ts", import.meta.url).href)});
         await acquire(process.argv[1]).catch(() => process.exit(7));`,
        directory,
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(7);
    expect(await readdir(directory)).toEqual([]);
    await (await acquire(directory))();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("never blocks on a FIFO in place of its lock or its observation", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-watch-fifo-"));
  const store = join(root, ".crewplane-state");
  const directory = join(store, "monitor");
  const lock = join(directory, "watcher.lock");
  const latest = join(directory, "latest.json");
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await mkdir(directory, { recursive: true });
    execFileSync("mkfifo", [lock, latest]);
    await expect(acquire(directory)).rejects.toThrow(`manually: ${lock}`);
    expect((await monitorStatus(store)).state).toBe("unavailable");
    expect((await poll(root, directory, settings)).changed).toBe(true);
    expect((await stat(latest)).isFile()).toBe(true);
    expect((await monitorStatus(store)).state).toBe("running");
  } finally {
    await unblock(lock);
    await unblock(latest);
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("passes on only well-formed alerts and known fields of a monitor snapshot", async () => {
  const store = await mkdtemp(join(tmpdir(), "relay-watch-alerts-"));
  try {
    await mkdir(join(store, "monitor"));
    const good = { key: "k", kind: "stale", agent: "B", task: null, text: "t" };
    await writeFile(
      join(store, "monitor/latest.json"),
      JSON.stringify({
        running: true,
        checkedAt: time.toISOString(),
        intervalSeconds: 30,
        error: { toString: "x" },
        extra: "x",
        alerts: [
          null,
          "text",
          { ...good, kind: 5 },
          { ...good, task: undefined },
          { ...good, extra: "x" },
        ],
      }),
    );
    expect(await monitorStatus(store, time)).toEqual({
      state: "error",
      checkedAt: time.toISOString(),
      alerts: [good],
      error: null,
    });
    await writeFile(join(store, "monitor/latest.json"), "null");
    expect((await monitorStatus(store)).state).toBe("unavailable");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("prints only JSON on stdout, without C1 or bidirectional characters", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-watch-output-"));
  const env = { ...process.env, CREWPLANE_COORD_DIR: "" };
  const node = (script: string) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root,
      env,
      encoding: "utf8",
    });
  const main = (...args: string[]) =>
    node(
      `const { monitorMain } = await import(${JSON.stringify(new URL("./watch.ts", import.meta.url).href)}); await monitorMain(${JSON.stringify(args)});`,
    );
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const messages = join(root, ".crewplane-state/messages");
    await mkdir(messages, { recursive: true });
    const id = "00000000-0000-4000-8000-000000000001";
    await writeFile(
      join(messages, `${id}.json`),
      JSON.stringify({
        id,
        at: "2026-01-01T00:00:00.000Z",
        from: "a\u009b31m\u202eb",
        to: "B",
        kind: "question",
        task: null,
        replyTo: null,
        text: "x",
      }),
    );
    const once = main("--once");
    expect(once.stderr).toContain("Checking coordination once");
    const line = JSON.parse(once.stdout);
    expect(line.alerts[0].text).toContain("a\u009b31m\u202eb");
    for (const text of [once.stdout, main("--status").stdout]) {
      expect(text).toContain("\\u009b31m\\u202e");
      expect(text).not.toMatch(/[\u0080-\u009f\u202a-\u202e]/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
