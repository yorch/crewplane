import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { control as parseControl } from "./engine/control-policy.ts";
import { endUnsupervisedRuns } from "./engine/end-runs.ts";
import { recoverControl } from "./recover.ts";
import {
  assertNoUnsupervisedRuns,
  cleanupNotice,
  findUnsupervisedRuns,
  inspectOwnedRun,
  leaseHolder,
  liveAgents,
  type OwnedRun,
  ownedRunsDirectory,
  processIdentity,
  recordOwnedRun,
  runProcesses,
  unsupervisedNotice,
  unsupervisedRunsIn,
} from "./run-ownership.ts";

const runId = "1794100000001-00000000-0000-4000-8000-000000000001";
const commandId = "00000000-0000-4000-8000-0000000000aa";
let control = "";
const started: ChildProcess[] = [];
beforeEach(() => {
  control = mkdtempSync(join(tmpdir(), "crewplane-owned-"));
});
afterEach(() => {
  for (const child of started.splice(0))
    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch {
      /* already gone */
    }
  rmSync(control, { recursive: true, force: true });
});

/** A stand-in agent: its own process group with one child, as the supervisor launches one. */
async function agent(
  options: { marked?: boolean; ignoreTerm?: boolean } = {},
): Promise<number> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `${options.ignoreTerm ? 'process.on("SIGTERM",()=>{});' : ""}
       require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(`${options.ignoreTerm ? 'process.on("SIGTERM",()=>{});' : ""}setInterval(()=>{},1000);console.log("up")`)}],{stdio:"inherit"});
       setInterval(()=>{},1000);`,
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH,
        ...(options.marked === false ? {} : { CREWPLANE_RUN_ID: runId }),
      },
    },
  );
  started.push(child);
  await new Promise<void>((resolve) =>
    child.stdout?.once("data", () => resolve()),
  );
  return child.pid as number;
}
const owned = (
  pid: number | null,
  extra: Partial<OwnedRun> = {},
): OwnedRun => ({
  version: 1,
  runId,
  lane: "worker",
  task: "T1",
  pid,
  identity: pid === null ? null : processIdentity(pid),
  launchedAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const state = (pid?: number) => ({
  version: 2,
  running: true,
  checkedAt: "2026-01-01T00:00:00.000Z",
  pid: 2 ** 22 + 12345,
  draining: false,
  held: [],
  commands: [],
  notices: {},
  controlSeq: 4,
  records: {
    "worker:T1": {
      key: "worker:T1",
      lane: "worker",
      task: "T1",
      cwd: "/nowhere",
      status: "running",
      reason: "",
      seen: [],
      runs: [],
      noProgress: 0,
      inputTokens: 0,
      outputTokens: 0,
      runId,
      ...(pid ? { pid, processGroupId: pid } : {}),
    },
  },
});
const saveState = (value: unknown) =>
  writeFileSync(join(control, "state.json"), JSON.stringify(value));
const loadState = () =>
  JSON.parse(readFileSync(join(control, "state.json"), "utf8"));
const deadOwner = {
  pid: 2 ** 22 + 12345,
  token: "00000000-0000-4000-8000-0000000000bb",
};
const cancelAll = (onBlocked: (error: unknown) => void = () => {}) =>
  endUnsupervisedRuns({
    control,
    onBlocked,
    matches: () => true,
    id: commandId,
    value: parseControl({
      action: "cancel",
      all: true,
      at: new Date().toISOString(),
    }),
    graceMs: 1000,
  });

describe("proof of ownership", () => {
  it("does not depend on PATH", async () => {
    const pid = await agent();
    const run = owned(pid);
    vi.stubEnv("PATH", "/nonexistent");
    try {
      expect(run.identity).not.toBeNull();
      expect(processIdentity(pid)).toBe(run.identity);
      expect(inspectOwnedRun(run)).toEqual({ state: "ours", pid });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("accepts the launched process and nothing else with its PID", async () => {
    const pid = await agent();
    expect(inspectOwnedRun(owned(pid))).toEqual({ state: "ours", pid });
    // The same boot and namespace but another start time: the PID was reused,
    // which cannot happen while the first group lives.
    const [scope] = (processIdentity(pid) as string).split("|");
    expect(inspectOwnedRun(owned(pid, { identity: `${scope}|1` }))).toEqual({
      state: "gone",
    });
  });
  it.runIf(process.platform === "linux")(
    "proves nothing about a PID recorded in another PID namespace, unless the machine has restarted",
    async () => {
      const pid = await agent();
      const [scope, ticks] = (processIdentity(pid) as string).split("|") as [
        string,
        string,
      ];
      const [os, boot] = scope.split("/");
      expect(
        inspectOwnedRun(
          owned(pid, { identity: `${os}/${boot}/pid:[1]|${ticks}` }),
        ),
      ).toEqual({ state: "unproven", pid });
      expect(
        inspectOwnedRun(owned(pid, { identity: `${os}/earlier/pid:[1]|7` })),
      ).toEqual({ state: "gone" });
    },
  );
  it("once the leader is gone, trusts only a member that carries the run id", async () => {
    for (const marked of [true, false]) {
      const pid = await agent({ marked });
      const run = owned(pid);
      process.kill(pid, "SIGKILL");
      await vi.waitFor(() => expect(processIdentity(pid)).toBeNull());
      expect(inspectOwnedRun(run)).toEqual({
        state: marked && process.platform === "linux" ? "ours" : "unproven",
        pid,
      });
    }
  });
  it.runIf(process.platform === "linux")(
    "finds a run whose supervisor died before it could record the PID",
    async () => {
      expect(inspectOwnedRun(owned(null))).toEqual({ state: "gone" });
      const pid = await agent();
      expect(inspectOwnedRun(owned(null))).toEqual({ state: "ours", pid });
    },
  );
  it("never proves a run that only state.json records, and reports a damaged record", async () => {
    const pid = await agent();
    const record = { lane: "worker", task: "T1", runId, pid };
    expect(findUnsupervisedRuns(control, [record]).runs).toMatchObject([
      { pid, verified: false },
    ]);
    mkdirSync(ownedRunsDirectory(control));
    const path = join(ownedRunsDirectory(control), "torn.json");
    writeFileSync(path, "{");
    const found = findUnsupervisedRuns(control);
    expect(found.damaged).toEqual([path]);
    expect(() => assertNoUnsupervisedRuns(found)).toThrow(path);
  });
  it("names every agent and says what to do about each kind", () => {
    const run = (pid: number, verified: boolean) => ({
      runId,
      lane: `lane${pid}`,
      task: "T1",
      pid,
      verified,
      startedAt: null,
    });
    expect(unsupervisedNotice([])).toBeNull();
    const both = unsupervisedNotice([run(11, true), run(12, true)]);
    expect(both).toContain("2 agents are still running");
    expect(both).toContain("lane11 on T1 (PID 11), lane12 on T1 (PID 12)");
    expect(both).toContain("crewplane cancel --all true");
    const doubtful = unsupervisedNotice([run(13, false)]);
    expect(doubtful).toContain("crewplane recover --ignore-pid 13");
    expect(doubtful).not.toContain("cancel --all");
  });
});

describe.runIf(process.platform === "linux")("processes left by a run", () => {
  it("are found by the run id, wherever they moved", async () => {
    const pid = await agent();
    const found = runProcesses(runId);
    // The stand-in and its child share one group.
    expect(found.pids).toContain(pid);
    expect(found.pids).toHaveLength(2);
    expect([...found.groups]).toEqual([pid]);
    expect(runProcesses(`${runId}0`).pids).toEqual([]);
  });
  it("are unknown, not absent, when a process of this user cannot be read", () => {
    const uid = process.getuid?.() as number;
    const look = (owner: number | null, options: { self?: number } = {}) => {
      const proc = mkdtempSync(join(tmpdir(), "crewplane-proc-"));
      symlinkSync(String(options.self ?? process.pid), join(proc, "self"));
      // PID 1 cannot be read either, but no run can have started it.
      mkdirSync(join(proc, "1", "environ"), { recursive: true });
      if (owner !== null) {
        // A directory in its place: reading it fails, but not with "gone".
        mkdirSync(join(proc, "500", "environ"), { recursive: true });
        writeFileSync(
          join(proc, "500", "status"),
          `Name:\tx\nUid:\t${owner}\t0\t0\t0\n`,
        );
      }
      const { pids, complete } = runProcesses(runId, proc);
      rmSync(proc, { recursive: true, force: true });
      return { pids, complete };
    };
    expect(look(null)).toEqual({ pids: [], complete: true });
    expect(look(uid)).toEqual({ pids: [], complete: false });
    expect(look(uid + 1)).toEqual({ pids: [], complete: true });
    expect(look(null, { self: 424242 })).toEqual({ pids: [], complete: false });
  });
  it("are named with the way on, without a false all-clear", () => {
    const run = { runId, lane: "worker", task: "T1" };
    const found = cleanupNotice({ ...run, pids: [41, 42], searched: true });
    expect(found).toContain("PID 41, 42");
    expect(found).toContain("`kill 41 42`");
    expect(found).toContain(
      "crewplane retry --lane worker --task T1 --confirm-cleanup true",
    );
    expect(cleanupNotice({ ...run, pids: [], searched: true })).toContain(
      "would not be found",
    );
    expect(cleanupNotice({ ...run, pids: [], searched: false })).toContain(
      "may still be alive",
    );
  });
});

describe("ending agents without a supervisor", () => {
  it.each([false, true])(
    "ends the whole group and leaves a failure for an explicit retry (ignores SIGTERM: %s)",
    async (ignoreTerm) => {
      const pid = await agent({ ignoreTerm });
      recordOwnedRun(control, owned(pid));
      saveState(state(pid));
      const result = await cancelAll();
      expect(result?.ended.map((run) => run.pid)).toEqual([pid]);
      expect(result?.remaining).toEqual([]);
      const saved = loadState();
      expect(saved.records["worker:T1"]).toMatchObject({
        status: "paused",
        pauseKind: "failure",
        cancelledRun: runId,
      });
      expect(saved.records["worker:T1"].pid).toBeUndefined();
      expect(saved.laneRev).toEqual({ worker: 1 });
      expect(saved.commands).toEqual([`${commandId}.json`]);
      expect(saved.controlLog).toMatchObject([
        {
          id: commandId,
          seq: 5,
          action: "cancel",
          outcome: "applied",
          code: "UNSUPERVISED_ENDED",
        },
      ]);
      expect(readdirSync(ownedRunsDirectory(control))).toEqual([]);
      expect(existsSync(join(control, "watcher.lock"))).toBe(false);
      expect(await cancelAll()).toBeNull();
    },
    20000,
  );
  it("does not signal a process it cannot prove", async () => {
    const pid = await agent();
    saveState(state(pid));
    const result = await cancelAll();
    expect(result).toMatchObject({ ended: [], unproven: [{ pid }] });
    expect(alive(pid)).toBe(true);
    expect(loadState().records["worker:T1"].status).toBe("running");
    expect(loadState().controlLog.at(-1)).toMatchObject({
      outcome: "refused",
      code: "OWNERSHIP_UNPROVEN",
    });
  });
  it("works when state.json is damaged", async () => {
    const pid = await agent();
    recordOwnedRun(control, owned(pid));
    writeFileSync(join(control, "state.json"), '{"version":2,"rec');
    expect((await cancelAll())?.ended).toHaveLength(1);
    expect(readFileSync(join(control, "state.json"), "utf8")).toBe(
      '{"version":2,"rec',
    );
  });
  it("says why it could not take the lease although an agent is left", async () => {
    recordOwnedRun(control, owned(await agent()));
    writeFileSync(join(control, "watcher.lock"), JSON.stringify(deadOwner));
    writeFileSync(join(control, "recovery.lock"), "{}");
    const blocked: unknown[] = [];
    expect(await cancelAll((error) => blocked.push(error))).toBeNull();
    expect(String(blocked[0])).toContain(join(control, "recovery.lock"));
  });
  it("lists live agents with and without a supervisor, and any doubt", async () => {
    expect(liveAgents(control)).toEqual({ runs: [], doubts: [] });
    const pid = await agent();
    recordOwnedRun(control, owned(pid));
    writeFileSync(
      join(control, "watcher.lock"),
      JSON.stringify({ pid: process.pid, token: "held" }),
    );
    expect(leaseHolder(control)).toBe(process.pid);
    expect(liveAgents(control)).toMatchObject({ runs: [{ pid }], doubts: [] });
    const torn = join(ownedRunsDirectory(control), "torn.json");
    writeFileSync(torn, "{");
    writeFileSync(join(control, "state.json"), "{");
    const { doubts } = liveAgents(control);
    expect(doubts).toHaveLength(2);
    expect(doubts.join()).toContain(join(control, "state.json"));
    expect(doubts.join()).toContain(torn);
  });
  it("leaves the runs of a live supervisor to that supervisor", async () => {
    const pid = await agent();
    recordOwnedRun(control, owned(pid));
    writeFileSync(
      join(control, "watcher.lock"),
      JSON.stringify({ pid: process.pid, token: "held" }),
    );
    expect(unsupervisedRunsIn(control)).toEqual([]);
    expect(await cancelAll()).toBeNull();
    expect(alive(pid)).toBe(true);
    expect(readdirSync(control)).not.toContain("recovery.lock");
  });
});

describe("a lease whose PID was reused", () => {
  const lease = (identity: string) =>
    writeFileSync(
      join(control, "watcher.lock"),
      JSON.stringify({ pid: process.pid, token: "old", identity }),
    );
  it("does not hide an agent, block its end or block recovery", async () => {
    const pid = await agent();
    recordOwnedRun(control, owned(pid));
    saveState(state(pid));
    const mine = processIdentity(process.pid) as string;
    lease(mine);
    expect(unsupervisedRunsIn(control)).toEqual([]);
    lease(`${mine.split("|")[0]}|1`);
    expect(unsupervisedRunsIn(control)).toMatchObject([
      { pid, verified: true },
    ]);
    expect((await cancelAll())?.ended).toHaveLength(1);
    lease(`${mine.split("|")[0]}|1`);
    expect(
      await recoverControl({ control, confirmed: false, ignorePids: [] }),
    ).toMatchObject({ status: "nothing-to-recover" });
  }, 20_000);
});

describe("recover", () => {
  const recover = (
    options: Partial<Parameters<typeof recoverControl>[0]> = {},
  ) =>
    recoverControl({ control, confirmed: false, ignorePids: [], ...options });
  it("explains, then sets a damaged state aside and holds every agent", async () => {
    const path = join(control, "state.json");
    writeFileSync(path, '{"version":2,"rec');
    await expect(recover()).rejects.toThrow(/state\.json.*--confirm true/s);
    expect(readFileSync(path, "utf8")).toBe('{"version":2,"rec');
    const result = await recover({ confirmed: true });
    expect(result.status).toBe("recovered");
    expect(readFileSync(result.setAside[0] as string, "utf8")).toBe(
      '{"version":2,"rec',
    );
    expect(loadState()).toMatchObject({
      running: false,
      instanceHeld: true,
      records: {},
    });
    expect((await recover({ confirmed: true })).status).toBe(
      "nothing-to-recover",
    );
  });
  it("changes nothing while an earlier agent runs", async () => {
    recordOwnedRun(control, owned(await agent()));
    writeFileSync(join(control, "state.json"), "{");
    await expect(recover({ confirmed: true })).rejects.toThrow(
      "crewplane cancel --all true",
    );
    expect(readFileSync(join(control, "state.json"), "utf8")).toBe("{");
  });
  it("disowns only a PID that is recorded and not proven to be an agent", async () => {
    const pid = await agent();
    saveState(state(pid));
    await expect(recover({ ignorePids: [2 ** 22 + 1] })).rejects.toThrow(
      "not recorded",
    );
    expect(await recover({ ignorePids: [pid] })).toMatchObject({
      status: "disowned",
      ignoredPids: [pid],
    });
    expect(alive(pid)).toBe(true);
    expect(loadState().records["worker:T1"]).toMatchObject({
      status: "paused",
      pauseKind: "failure",
    });
    expect(unsupervisedRunsIn(control)).toEqual([]);
    recordOwnedRun(control, owned(pid));
    await expect(recover({ ignorePids: [pid] })).rejects.toThrow(
      "cancel --all",
    );
  });
});
