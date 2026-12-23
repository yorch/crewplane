import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  isProcessAlive,
  isZombie,
  onlyZombies,
  probeAgent,
  probeDetail,
  probeProcess,
  validPid,
} from "./liveness.ts";

afterEach(() => vi.restoreAllMocks());

const failWith = (code: string) =>
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error(code), { code });
  });

it("sees whether it ignores hangups, from /proc or from the C library", () => {
  const module = JSON.stringify(new URL("./liveness.ts", import.meta.url).href);
  // Run by Bun, like the executable: Node has no `bun:ffi`.
  const answers = (...command: string[]) =>
    ["/proc", "/no-such-proc"].map((proc) => {
      const script = `const { ignoresHangup } = await import(${module}); process.stdout.write(String(await ignoresHangup("${proc}")));`;
      const [file = "", ...args] = [...command, "bun", "-e", script];
      return execFileSync(file, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    });
  expect(answers("/usr/bin/env")).toEqual(["false", "false"]);
  expect(answers("nohup")).toEqual(["true", "true"]);
});

it("classifies signal-0 outcomes: only ESRCH is dead; EPERM and others are unknown", () => {
  failWith("ESRCH");
  expect(probeProcess(4242)).toBe("dead");
  expect(isProcessAlive(4242)).toBe(false);
  failWith("EPERM");
  expect(probeProcess(4242)).toBe("unknown");
  expect(probeDetail(4242)).toEqual({ state: "unknown", code: "EPERM" });
  // Conservative callers keep treating an unprovable process as possibly alive.
  expect(isProcessAlive(4242)).toBe(true);
  failWith("EINVAL");
  expect(probeProcess(4242)).toBe("unknown");
  expect(isProcessAlive(4242)).toBe(true);
});

it("reports the running process alive and never signals invalid pids", () => {
  expect(probeProcess(process.pid)).toBe("alive");
  const kill = vi.spyOn(process, "kill");
  for (const pid of [undefined, 0, -1, 1.5, Number.NaN])
    expect(isProcessAlive(pid)).toBe(false);
  expect(validPid(process.pid)).toBe(true);
  expect(kill).not.toHaveBeenCalled();
});

/** A synthetic /proc: `[pid, state, group, threads]` per process. */
function fakeProc(
  processes: Array<[number, string, number, number]>,
  self = process.pid,
) {
  const proc = mkdtempSync(join(tmpdir(), "crewplane-proc-"));
  symlinkSync(String(self), join(proc, "self"));
  for (const [pid, state, group, threads] of processes) {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(
      join(proc, String(pid), "stat"),
      `${pid} (odd) name (x) ${state} 1 ${group} ${group} 0 -1 0 0 0 0 0 0 0 0 0 20 0 ${threads} 0 99 0`,
    );
  }
  return proc;
}

it.runIf(process.platform === "linux")(
  "counts a group as gone only when /proc proves every member is an exited zombie",
  () => {
    const init: [number, string, number, number] = [1, "S", 1, 1];
    const check = (
      processes: Array<[number, string, number, number]>,
      self?: number,
    ) => {
      const proc = fakeProc(processes, self);
      try {
        return onlyZombies(500, proc);
      } finally {
        rmSync(proc, { recursive: true, force: true });
      }
    };
    expect(check([init, [500, "Z", 500, 1], [501, "X", 500, 0]])).toBe(true);
    expect(check([init, [500, "Z", 500, 1], [501, "S", 500, 1]])).toBe(false);
    // An exited main thread reads as Z while other threads still run.
    expect(check([init, [500, "Z", 500, 2]])).toBe(false);
    // No visible member, hidden processes or a foreign PID namespace: no proof.
    expect(check([init])).toBe(false);
    expect(check([[500, "Z", 500, 1]])).toBe(false);
    expect(check([init, [500, "Z", 500, 1]], 424242)).toBe(false);
    // An unreadable member is doubt, not absence.
    const proc = fakeProc([init, [500, "Z", 500, 1]]);
    mkdirSync(join(proc, "501"));
    expect(onlyZombies(500, proc)).toBe(false);
    rmSync(proc, { recursive: true, force: true });
  },
);

it.runIf(process.platform === "linux")(
  "counts one process as gone only when /proc proves that it is an exited zombie",
  () => {
    const check = (
      processes: Array<[number, string, number, number]>,
      self?: number,
    ) => {
      const proc = fakeProc(processes, self);
      try {
        return isZombie(500, proc);
      } finally {
        rmSync(proc, { recursive: true, force: true });
      }
    };
    expect(check([[500, "Z", 7, 1]])).toBe(true);
    expect(check([[500, "S", 7, 1]])).toBe(false);
    // An exited main thread reads as Z while other threads still run.
    expect(check([[500, "Z", 7, 2]])).toBe(false);
    // Hidden, or described by another PID namespace: no proof.
    expect(check([[1, "S", 1, 1]])).toBe(false);
    expect(check([[500, "Z", 7, 1]], 424242)).toBe(false);
  },
);

it("judges an agent by its whole group once its first process is gone", () => {
  const probe = (alive: number[]) => (pid: number) =>
    alive.includes(pid) ? ("alive" as const) : ("dead" as const);
  expect(probeAgent(500, probe([500, -500]))).toBe("alive");
  expect(probeAgent(500, probe([-500]))).toBe("alive");
  expect(probeAgent(500, probe([]))).toBe("dead");
});

it.runIf(process.platform === "linux")(
  "reports a real killed process that its parent never reaps as dead",
  async () => {
    const parent = spawn("sh", ["-c", "sleep 30 & echo $!; exec sleep 30"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      const pid = await new Promise<number>((resolve) =>
        parent.stdout?.once("data", (text) => resolve(Number(text))),
      );
      expect(isProcessAlive(pid)).toBe(true);
      await vi.waitFor(() =>
        expect(readFileSync(`/proc/${parent.pid}/comm`, "utf8")).toBe(
          "sleep\n",
        ),
      );
      process.kill(pid, "SIGKILL");
      await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), 5000);
      // It is still in the process table: signal 0 alone cannot tell.
      expect(probeDetail(pid).state).toBe("alive");
    } finally {
      parent.kill("SIGKILL");
    }
  },
);

it.runIf(process.platform === "linux")(
  "reports a real group of unreaped zombies dead and one with a live member alive",
  async () => {
    // The shell becomes a sleeper that never reaps the group leader it started.
    // The leader waits for that: a shell still running could reap it first.
    const orphaned =
      'until read c </proc/$PPID/comm && [ "$c" = sleep ]; do sleep 0.01; done;';
    const start = (script: string) =>
      spawn("sh", ["-c", `setsid sh -c '${script}' & echo $!; exec sleep 30`], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    const groupOf = (child: ReturnType<typeof start>) =>
      new Promise<number>((resolve) =>
        child.stdout?.once("data", (text) => resolve(Number(text))),
      );
    const zombie = start(`${orphaned} exit 0`);
    const live = start(`${orphaned} sleep 30 & exit 0`);
    const [dead, held] = await Promise.all([groupOf(zombie), groupOf(live)]);
    try {
      // A group that setsid has not created yet reads as dead too, so wait
      // until each leader has exited inside its own group.
      const leader = (group: number) => {
        const stat = readFileSync(`/proc/${group}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return { state: fields[0], group: Number(fields[2]) };
      };
      await vi.waitFor(() => {
        for (const group of [dead, held])
          expect(leader(group)).toEqual({ state: "Z", group });
      }, 5000);
      // One scan may prove nothing (any process exiting meanwhile is doubt), so
      // ask again, as the supervisor does.
      await vi.waitFor(() => expect(probeProcess(-dead)).toBe("dead"), 5000);
      // Signal 0 alone still sees the unreaped group.
      expect(probeDetail(-dead).state).toBe("alive");
      expect(probeProcess(-held)).toBe("alive");
    } finally {
      process.kill(-held, "SIGKILL");
      zombie.kill("SIGKILL");
      live.kill("SIGKILL");
    }
  },
);
