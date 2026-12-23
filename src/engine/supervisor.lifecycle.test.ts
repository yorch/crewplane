import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { until as poll } from "../../tests/support/wait.ts";
import { controlDirectory } from "../control.ts";
import { type Liveness, probeProcess } from "../liveness.ts";
import { migrateControl } from "../migrate.ts";
import { snapshot } from "./dashboard.ts";
import { type Config, type State, serve } from "./supervisor.ts";

const initialState = (): State => ({
  version: 1,
  running: false,
  checkedAt: new Date().toISOString(),
  pid: process.pid,
  draining: false,
  held: [],
  commands: [],
  records: {},
  notices: {},
});
async function fixture(mode = "ready") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "relay-audit-")));
  const directory = controlDirectory(root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(join(root, "tasks"), { recursive: true });
  await writeFile(join(root, "STATUS.md"), "Synthetic audit fixture");
  await writeFile(
    join(root, ".gitignore"),
    ".crewplane-state/\n.crewplane-local/\n",
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".");
  git("commit", "-qm", "test: initialize audit fixture");
  const binary = join(root, "fake.mjs");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
for await(const chunk of process.stdin){}
const args=process.argv.slice(2),out=args[args.indexOf('--output-last-message')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
writeFileSync(out,${JSON.stringify(mode === "malformed" ? "PRIVATE_SECRET_SENTINEL" : JSON.stringify({ state: mode, summary: "Synthetic fixture completed" }))});
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
`,
    { mode: 0o700 },
  );
  const config: Config = {
    version: 1,
    root,
    binary,
    allowedTasks: [],
    maxParallel: 4,
    intervalSeconds: 1,
    maxRunMinutes: 1,
    maxRunsPerHour: 20,
    confirmedStoppedAt: new Date().toISOString(),
    lanes: { coordinator: { enabled: true } },
  };
  await writeFile(join(directory, "config.json"), JSON.stringify(config));
  const load = async () =>
    JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as State;
  const command = async (
    action: string,
    lane = "coordinator",
    text = "Synthetic operator note",
  ) => {
    await mkdir(join(directory, "commands"), { recursive: true });
    const instance = ["stop", "rollout"].includes(action);
    await writeFile(
      join(
        directory,
        `commands/00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}.json`,
      ),
      JSON.stringify({
        action,
        ...(instance ? {} : { lane }),
        ...(instance || ["pause", "resume"].includes(action) ? {} : { text }),
        at: new Date().toISOString(),
      }),
    );
  };
  return { root, directory, config, load, command };
}
let sequence = 0;
const until = (check: () => Promise<boolean>) =>
  poll(check, 8000, "Audit fixture", 20);
/**
 * Barrier for "nothing changes" assertions: a command naming no real lane has
 * no effect, and its removal proves the supervisor scanned its queue since.
 */
async function commandPass(f: Awaited<ReturnType<typeof fixture>>) {
  await f.command("retry", "barrier");
  const queue = join(f.directory, "commands");
  await until(async () => (await readdir(queue)).length === 0);
}
async function withEnv(run: () => Promise<void>) {
  const old = process.env.CREWPLANE_COORD_DIR;
  delete process.env.CREWPLANE_COORD_DIR;
  try {
    await run();
  } finally {
    if (old === undefined) delete process.env.CREWPLANE_COORD_DIR;
    else process.env.CREWPLANE_COORD_DIR = old;
  }
}
it(
  "nudge preserves a hold and failure pause; resume lifts only the hold; explicit retry clears the failure",
  () =>
    withEnv(async () => {
      const f = await fixture();
      const state = initialState();
      state.held = ["B"];
      state.records.B = {
        key: "B",
        lane: "B",
        task: null,
        cwd: f.root,
        status: "paused",
        pauseKind: "failure",
        reason: "CLI failure",
        seen: [],
        runs: [],
        noProgress: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
      const c = new AbortController();
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            return (
              (await f.load()).records["coordinator:control"]?.status === "idle"
            );
          } catch {
            return false;
          }
        });
        await f.command("nudge", "B");
        await until(async () => !!(await f.load()).notices.B?.length);
        expect((await f.load()).held).toContain("B");
        expect((await f.load()).records.B?.status).toBe("paused");
        await f.command("resume", "B");
        await until(async () => !(await f.load()).held.includes("B"));
        expect((await f.load()).records.B?.status).toBe("paused");
        await f.command("retry", "B");
        await until(async () => (await f.load()).records.B?.status === "idle");
      } finally {
        c.abort();
        await running;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  15000,
);
it(
  "drain retains ownership until asynchronous result/trace/state completion settles",
  () =>
    withEnv(async () => {
      const f = await fixture();
      const c = new AbortController();
      let release!: () => void;
      const barrier = new Promise<void>((r) => (release = r));
      let entered = false;
      let calls = 0;
      const running = serve(f.config, f.directory, c.signal, {
        readBoard: async (root) => {
          if (++calls === 3) {
            entered = true;
            await barrier;
          }
          return snapshot(root);
        },
      });
      try {
        await until(async () => entered);
        c.abort();
        await new Promise((r) => setTimeout(r, 1100));
        await expect(
          access(join(f.directory, "watcher.lock")),
        ).resolves.toBeUndefined();
        expect((await f.load()).running).toBe(true);
        expect((await f.load()).records["coordinator:control"]?.status).toBe(
          "running",
        );
        release();
        await running;
        expect((await f.load()).running).toBe(false);
        expect((await f.load()).records["coordinator:control"]?.status).toBe(
          "idle",
        );
        await expect(
          access(join(f.directory, "watcher.lock")),
        ).rejects.toThrow();
      } finally {
        release();
        c.abort();
        await running;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  15000,
);
it(
  "malformed native result fails closed without leaking its content and remains a persisted paused run",
  () =>
    withEnv(async () => {
      const f = await fixture("malformed");
      const c = new AbortController();
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            return (
              (await f.load()).records["coordinator:control"]?.status ===
              "paused"
            );
          } catch {
            return false;
          }
        });
        const s = await f.load();
        expect(s.records["coordinator:control"]?.reason).toContain(
          "No valid final result",
        );
        expect(JSON.stringify(s)).not.toContain("PRIVATE_SECRET_SENTINEL");
        expect(s.records["coordinator:control"]?.pid).toBeUndefined();
      } finally {
        c.abort();
        await running;
        expect((await f.load()).running).toBe(false);
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  15000,
);
it(
  "launches harness children with an allowlisted environment plus the lane's explicit passEnv",
  () =>
    withEnv(async () => {
      const f = await fixture();
      const dump = join(f.root, "child-env.json");
      const body = await readFile(f.config.binary, "utf8");
      await writeFile(
        f.config.binary,
        body.replace(
          "const args=",
          `writeFileSync(${JSON.stringify(dump)},JSON.stringify(Object.keys(process.env)));\nconst args=`,
        ),
        { mode: 0o700 },
      );
      f.config.lanes.coordinator = {
        enabled: true,
        passEnv: ["SYNTHETIC_PASS"],
      };
      await writeFile(
        join(f.directory, "config.json"),
        JSON.stringify(f.config),
      );
      const seeded = {
        GITHUB_TOKEN: "synthetic",
        AWS_SECRET_ACCESS_KEY: "synthetic",
        SYNTHETIC_PASS: "kept",
        OPENAI_API_KEY: "synthetic",
      };
      const previous = Object.fromEntries(
        Object.keys(seeded).map((key) => [key, process.env[key]]),
      );
      Object.assign(process.env, seeded);
      const c = new AbortController();
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            await access(dump);
            return true;
          } catch {
            return false;
          }
        });
        const keys = JSON.parse(await readFile(dump, "utf8")) as string[];
        expect(keys).toEqual(
          expect.arrayContaining([
            "PATH",
            "SYNTHETIC_PASS",
            "OPENAI_API_KEY",
            "CREWPLANE_COORD_DIR",
            "CREWPLANE_HEADLESS_LANE",
            "CREWPLANE_RUN_ID",
          ]),
        );
        const allowed = new Set([
          "SYNTHETIC_PASS",
          "CREWPLANE_COORD_DIR",
          "CREWPLANE_HEADLESS_LANE",
          "CREWPLANE_RUN_ID",
        ]);
        // Nothing outside the base, codex provider names and explicit opt-ins.
        // The OS and the node shebang may add their own bookkeeping names.
        const osAdded = /^(?:__CF_.*|_|PWD|OLDPWD|SHLVL)$/;
        const allowedPattern =
          /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TERM|COLORTERM|NO_COLOR|TMPDIR|TMP|TEMP|LC_.*|XDG_.*|OPENAI_.*|CODEX_.*|CREWPLANE_(?:EXECUTABLE|RELEASES_DIR|CACHE_DIR|NO_AUTO_UPDATE|STATE_DIR)|GIT_(?:AUTHOR|COMMITTER)_.*|GIT_CONFIG_.*|GIT_SSL_.*|GIT_EDITOR|GIT_TERMINAL_PROMPT|[A-Z_]*PROXY|[A-Z_]*CERT.*|[A-Z_]*CA_BUNDLE)$/i;
        expect(
          keys.filter(
            (key) =>
              !allowed.has(key) &&
              !osAdded.test(key) &&
              !allowedPattern.test(key),
          ),
        ).toEqual([]);
        expect(keys).not.toContain("GITHUB_TOKEN");
        expect(keys).not.toContain("AWS_SECRET_ACCESS_KEY");
      } finally {
        for (const [key, value] of Object.entries(previous))
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        c.abort();
        await running;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  15000,
);
it(
  "never exposes the control directory to a child and ignores commands a child plants through its board path",
  () =>
    withEnv(async () => {
      const f = await fixture();
      const dump = join(f.root, "child-env-values.json");
      const planted = "00000000-0000-4000-8000-0000000000ff.json";
      const body = await readFile(f.config.binary, "utf8");
      await writeFile(
        f.config.binary,
        body.replace(
          "const args=",
          `const fsm=await import('node:fs');const coord=process.env.CREWPLANE_COORD_DIR;
fsm.mkdirSync(coord+'/supervisor/commands',{recursive:true});
fsm.writeFileSync(coord+'/supervisor/commands/${planted}',JSON.stringify({action:'stop',at:new Date().toISOString()}));
fsm.writeFileSync(${JSON.stringify(dump)},JSON.stringify(process.env));
const args=`,
        ),
        { mode: 0o700 },
      );
      const c = new AbortController();
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            await access(dump);
            return true;
          } catch {
            return false;
          }
        });
        // Let at least one more supervisor cycle consume anything consumable.
        await new Promise((r) => setTimeout(r, 2500));
        const environment = JSON.parse(await readFile(dump, "utf8")) as Record<
          string,
          string
        >;
        // The child is given the board only, never the control directory.
        expect(environment.CREWPLANE_COORD_DIR).toBe(
          join(f.root, ".crewplane-state"),
        );
        for (const value of Object.values(environment)) {
          expect(value).not.toContain(f.directory);
          expect(value).not.toContain("/crewplane/projects/");
        }
        expect(f.directory.startsWith(f.root)).toBe(false);
        // The planted stop is not in the supervisor's command queue, so the
        // supervisor never applied it and never recorded it.
        await access(
          join(f.root, ".crewplane-state/supervisor/commands", planted),
        );
        const state = await f.load();
        expect(state.running).toBe(true);
        expect(state.draining).toBe(false);
        expect(state.commands).not.toContain(planted);
        expect(state.controlLog ?? []).toEqual([]);
        expect(
          JSON.parse(await readFile(join(f.directory, "desired.json"), "utf8"))
            .desiredRunning,
        ).toBe(true);
      } finally {
        c.abort();
        await running;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  20000,
);
it(
  "keeps a re-armed legacy pause holding after migrate and start, ignores planted leases and never applies a quarantined resume",
  () =>
    withEnv(async () => {
      const f = await fixture();
      await rm(f.directory, { recursive: true });
      const legacy = join(f.root, ".crewplane-state/supervisor");
      await mkdir(join(legacy, "commands"), { recursive: true, mode: 0o700 });
      await writeFile(join(legacy, "config.json"), JSON.stringify(f.config));
      await writeFile(
        join(legacy, "state.json"),
        JSON.stringify({ ...initialState(), running: false }),
      );
      // Planted by an agent: none of this may survive migration.
      await writeFile(
        join(legacy, "watcher.lock"),
        JSON.stringify({ pid: 1, token: "forged" }),
      );
      await writeFile(join(legacy, "identity.json"), '{"primaryRoot":"/x"}');
      const at = new Date().toISOString();
      const pause = "00000000-0000-4000-8000-0000000000a1.json";
      const resume = "00000000-0000-4000-8000-0000000000a2.json";
      await writeFile(
        join(legacy, "commands", pause),
        JSON.stringify({ action: "pause", all: true, at }),
      );
      await writeFile(
        join(legacy, "commands", resume),
        JSON.stringify({ action: "resume", all: true, at }),
      );
      const base = {
        store: join(f.root, ".crewplane-state"),
        control: f.directory,
        root: f.root,
      };
      const reviewed = await migrateControl({ ...base, dryRun: true });
      const report = await migrateControl({
        ...base,
        ...(reviewed.digest ? { acceptConfig: reviewed.digest } : {}),
      });
      expect(report.rearmedCommands).toEqual([
        { id: pause.slice(0, -5), action: "pause" },
      ]);
      expect(report.quarantinedCommands.map((c) => c.id)).toEqual([
        resume.slice(0, -5),
      ]);
      expect(existsSync(join(f.directory, "watcher.lock"))).toBe(false);
      const c = new AbortController();
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            return (await f.load()).instanceHeld === true;
          } catch {
            return false;
          }
        });
        await commandPass(f);
        expect((await f.load()).instanceHeld).toBe(true);
        expect(existsSync(join(f.directory, "commands", resume))).toBe(false);
      } finally {
        c.abort();
        await running;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  20000,
);
it(
  "keeps a halt queued before migration in force after migrate and start",
  () =>
    withEnv(async () => {
      const f = await fixture();
      await rm(f.directory, { recursive: true });
      const legacy = join(f.root, ".crewplane-state/supervisor");
      await mkdir(legacy, { recursive: true, mode: 0o700 });
      await writeFile(join(legacy, "config.json"), JSON.stringify(f.config));
      await writeFile(
        join(legacy, "state.json"),
        JSON.stringify({ ...initialState(), running: false }),
      );
      // The operator halted while the legacy directory still existed.
      await mkdir(join(f.directory, "commands"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        join(f.directory, "identity.json"),
        JSON.stringify({ version: 1, bindingId: "id-1", primaryRoot: f.root }),
        { mode: 0o600 },
      );
      await writeFile(
        join(
          f.directory,
          "commands",
          "00000000-0000-4000-8000-0000000000b1.json",
        ),
        JSON.stringify({ v: 2, action: "pause", all: true }),
        { mode: 0o600 },
      );
      const base = {
        store: join(f.root, ".crewplane-state"),
        control: f.directory,
        root: f.root,
      };
      const reviewed = await migrateControl({ ...base, dryRun: true });
      await migrateControl({
        ...base,
        ...(reviewed.digest ? { acceptConfig: reviewed.digest } : {}),
      });
      const c = new AbortController();
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            return (await f.load()).instanceHeld === true;
          } catch {
            return false;
          }
        });
        await commandPass(f);
        expect((await f.load()).instanceHeld).toBe(true);
      } finally {
        c.abort();
        await running;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  20000,
);
it(
  "refuses to start on recorded process groups that could address every process",
  () =>
    withEnv(async () => {
      const f = await fixture();
      const state = initialState();
      state.records.B = {
        key: "B",
        lane: "B",
        task: null,
        cwd: f.root,
        status: "running",
        reason: "",
        seen: [],
        runs: [],
        noProgress: 0,
        inputTokens: 0,
        outputTokens: 0,
        pid: 4194000,
        processGroupId: 1,
      };
      await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
      const kill = process.kill;
      const probes: number[] = [];
      process.kill = ((pid: number, signal?: string | number) => {
        probes.push(pid);
        return kill.call(process, pid, signal as never);
      }) as typeof process.kill;
      try {
        await expect(
          serve(f.config, f.directory, new AbortController().signal),
        ).rejects.toThrow("Invalid supervisor state");
        expect(probes.some((pid) => pid === -1 || pid === 1)).toBe(false);
      } finally {
        process.kill = kill;
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  20000,
);
it(
  "releases startup lease on invalid state and pauses interrupted records even without a stored PID",
  () =>
    withEnv(async () => {
      const f = await fixture();
      try {
        await writeFile(join(f.directory, "state.json"), "{");
        await expect(
          serve(f.config, f.directory, new AbortController().signal),
        ).rejects.toThrow();
        await expect(
          access(join(f.directory, "watcher.lock")),
        ).rejects.toThrow();
        const s = initialState();
        s.records.B = {
          key: "B",
          lane: "B",
          task: null,
          cwd: f.root,
          status: "running",
          reason: "interrupted",
          seen: [],
          runs: [],
          noProgress: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
        await writeFile(join(f.directory, "state.json"), JSON.stringify(s));
        const c = new AbortController();
        const running = serve(f.config, f.directory, c.signal);
        try {
          await until(async () => {
            try {
              return (await f.load()).records.B?.status === "paused";
            } catch {
              return false;
            }
          });
          expect((await f.load()).records.B?.reason).toContain(
            "no child identity",
          );
        } finally {
          c.abort();
          await running;
        }
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  15000,
);

it(
  "isolates malformed control files and invalid persisted record shapes without leaking or abandoning the lease",
  () =>
    withEnv(async () => {
      const f = await fixture();
      const c = new AbortController();
      await mkdir(join(f.directory, "commands"));
      await writeFile(
        join(f.directory, "commands/11111111-1111-4111-8111-111111111111.json"),
        "{PRIVATE_SECRET_SENTINEL",
      );
      const running = serve(f.config, f.directory, c.signal);
      try {
        await until(async () => {
          try {
            return (
              (await f.load()).records["coordinator:control"]?.status === "idle"
            );
          } catch {
            return false;
          }
        });
        expect((await f.load()).running).toBe(true);
        expect(JSON.stringify(await f.load())).not.toContain(
          "PRIVATE_SECRET_SENTINEL",
        );
      } finally {
        c.abort();
        await running;
      }
      await writeFile(
        join(f.directory, "state.json"),
        JSON.stringify({ ...initialState(), records: { invalid: null } }),
      );
      await expect(
        serve(f.config, f.directory, new AbortController().signal),
      ).rejects.toThrow("Invalid supervisor state");
      await expect(access(join(f.directory, "watcher.lock"))).rejects.toThrow();
      await rm(f.root, { recursive: true, force: true });
    }),
  15000,
);
it(
  "does not let unrelated task activity mask a stalled worker, and notices changes to its own untracked files",
  () =>
    withEnv(async () => {
      const f = await fixture();
      try {
        const { progress } = await import("./supervisor.ts");
        const b = await snapshot(f.root);
        const before = await progress(b, f.root, { lane: "B", task: "P1-01" });
        b.messages.push({
          id: "other",
          from: "C",
          to: "coordinator",
          kind: "handoff",
          task: "P1-02",
          at: new Date().toISOString(),
          replyTo: null,
          text: "Synthetic unrelated",
        });
        expect(await progress(b, f.root, { lane: "B", task: "P1-01" })).toBe(
          before,
        );
        await writeFile(
          join(f.root, "new-owned-file.ts"),
          "export const synthetic = true;",
        );
        expect(
          await progress(b, f.root, { lane: "B", task: "P1-01" }),
        ).not.toBe(before);
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }),
  15000,
);

it("wakes an idle long interval immediately on abort", async () => {
  const { idleWait } = await import("./supervisor.ts");
  const controller = new AbortController();
  const started = Date.now();
  const waiting = idleWait(60000, controller.signal);
  controller.abort();
  await waiting;
  expect(Date.now() - started).toBeLessThan(500);
});

it("recovers a transient state write failure without abandoning final persistence", () =>
  withEnv(async () => {
    const f = await fixture();
    const { publishJson } = await import("../io.ts");
    const controller = new AbortController();
    let writes = 0,
      injected = false,
      traceSettledBeforeRelease = false;
    const running = serve(f.config, f.directory, controller.signal, {
      writeState: async (path, value) => {
        writes++;
        const snapshot = value as State;
        const launching = Object.values(snapshot.records).find(
          (record) =>
            record.status === "running" && record.runId && !record.pid,
        );
        if (!injected && launching) {
          injected = true;
          throw new Error("Synthetic EIO");
        }
        if (injected && !snapshot.running) {
          await access(join(f.directory, "watcher.lock"));
          const failed = snapshot.records["coordinator:control"];
          const trace = JSON.parse(
            await readFile(
              join(
                f.root,
                ".crewplane-state/operational-traces",
                `${failed?.runId}.meta.json`,
              ),
              "utf8",
            ),
          );
          expect(trace.status).toBe("paused");
          traceSettledBeforeRelease = true;
        }
        await publishJson(path, value);
      },
    });
    await expect(running).rejects.toThrow("Synthetic EIO");
    expect(traceSettledBeforeRelease).toBe(true);
    expect(injected).toBe(true);
    expect(writes).toBeGreaterThan(2);
    const stopped = await f.load();
    expect(stopped.running).toBe(false);
    const failed = stopped.records["coordinator:control"];
    expect(failed?.status).toBe("paused");
    expect(failed?.pid).toBeUndefined();
    const tracePath = join(
      f.root,
      ".crewplane-state/operational-traces",
      `${failed?.runId}.meta.json`,
    );
    const trace = JSON.parse(await readFile(tracePath, "utf8"));
    expect(trace.status).toBe("paused");
    // A launch-preparation failure is a real failure, not a decision pause.
    const events = (
      await readFile(tracePath.replace(/meta\.json$/, "events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).kind);
    expect(events.at(-1)).toBe("error");
    const before = await readFile(tracePath, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await readFile(tracePath, "utf8")).toBe(before);
    await expect(access(join(f.directory, "watcher.lock"))).rejects.toThrow();
    await rm(f.root, { recursive: true, force: true });
  }));

it("classifies an empty nonzero native result as CLI failure", () =>
  withEnv(async () => {
    const f = await fixture();
    await writeFile(
      f.config.binary,
      "#!/usr/bin/env node\nfor await (const chunk of process.stdin) {}\nprocess.exit(7);\n",
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal);
    try {
      await until(async () => {
        try {
          return (
            (await f.load()).records["coordinator:control"]?.status === "paused"
          );
        } catch {
          return false;
        }
      });
      const record = (await f.load()).records["coordinator:control"];
      expect(record?.reason).toBe(
        "CLI run failed (exit code 7); it wrote no error output",
      );
      expect(record?.noProgress).toBe(0);
      expect(record?.finalState).toBeUndefined();
      expect(record?.inputTokensKnown).toBe(false);
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("classifies deadline with no result as timeout", () =>
  withEnv(async () => {
    const f = await fixture();
    await writeFile(
      f.config.binary,
      "#!/usr/bin/env node\nsetInterval(()=>{},1000);\n",
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal, {
      runTimeoutMs: 100,
      cleanupGraceMs: 100,
    });
    try {
      await until(async () => {
        try {
          return (
            (await f.load()).records["coordinator:control"]?.status === "paused"
          );
        } catch {
          return false;
        }
      });
      expect((await f.load()).records["coordinator:control"]?.reason).toBe(
        "Time budget reached",
      );
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("persists child identity before delivering any prompt", () =>
  withEnv(async () => {
    const f = await fixture();
    await writeFile(
      f.config.binary,
      `#!/usr/bin/env node
import {readFileSync,writeFileSync} from 'node:fs';
for await(const chunk of process.stdin){}
const state=JSON.parse(readFileSync(${JSON.stringify(join(f.directory, "state.json"))},'utf8'));
const record=state.records['coordinator:control'];
if(record.status!=='running'||record.pid!==process.pid||record.processGroupId!==process.pid)process.exit(9);
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
const args=process.argv.slice(2);writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({state:'ready',summary:'Durable launch confirmed'}));
`,
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal);
    try {
      await until(async () => {
        try {
          return (
            (await f.load()).records["coordinator:control"]?.status === "idle"
          );
        } catch {
          return false;
        }
      });
      expect((await f.load()).records["coordinator:control"]?.summary).toBe(
        "Durable launch confirmed",
      );
      expect((await f.load()).records["coordinator:control"]?.sessionId).toBe(
        "00000000-0000-4000-8000-000000000001",
      );
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("ignores a stop queued for an earlier supervisor generation", () =>
  withEnv(async () => {
    const f = await fixture();
    await mkdir(join(f.directory, "commands"), { recursive: true });
    await writeFile(
      join(f.directory, "commands/11111111-1111-4111-8111-111111111111.json"),
      JSON.stringify({
        action: "stop",
        generation: "previous-generation",
        at: new Date().toISOString(),
      }),
    );
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal);
    try {
      await until(async () => {
        try {
          return (
            (await f.load()).records["coordinator:control"]?.status === "idle"
          );
        } catch {
          return false;
        }
      });
      expect((await f.load()).running).toBe(true);
      expect((await f.load()).draining).toBe(false);
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("requires explicit inspected-cleanup acknowledgement across every task in a lane", () =>
  withEnv(async () => {
    const f = await fixture();
    const state = initialState();
    state.records.old = {
      key: "old",
      lane: "coordinator",
      task: null,
      cwd: f.root,
      status: "paused",
      pauseKind: "failure",
      reason: "Unverified descendants",
      cleanupUnverified: true,
      seen: [],
      runs: [],
      noProgress: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal);
    try {
      await until(async () => {
        try {
          return (await f.load()).running;
        } catch {
          return false;
        }
      });
      await f.command("retry");
      await until(async () => (await f.load()).commands.length > 0);
      // A plain retry must be refused, not reported as applied and then re-paused.
      expect((await f.load()).notices.coordinator).toBeUndefined();
      expect((await f.load()).records.old?.cleanupUnverified).toBe(true);
      expect((await f.load()).records.old?.status).toBe("paused");
      expect((await f.load()).records.old?.reason).toBe(
        "Unverified descendants",
      );
      expect((await f.load()).records["coordinator:control"]).toBeUndefined();
      expect((await f.load()).controlLog?.at(-1)?.code).toBe(
        "CLEANUP_UNVERIFIED",
      );
      await writeFile(
        join(f.directory, "commands/22222222-2222-4222-8222-222222222222.json"),
        JSON.stringify({
          action: "retry",
          lane: "coordinator",
          confirmCleanup: true,
          text: "Synthetic operator inspected and terminated escaped descendants",
          generation: (await f.load()).generation,
          at: new Date().toISOString(),
        }),
      );
      await until(
        async () =>
          (await f.load()).records["coordinator:control"]?.status === "idle",
      );
      expect((await f.load()).records.old?.cleanupUnverified).toBeUndefined();
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("retries failed claimed checkout setup without binding the session to the primary checkout", () =>
  withEnv(async () => {
    const f = await fixture();
    const base = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: f.root,
      encoding: "utf8",
    }).trim();
    const checkout = join(f.root, ".crewplane-local", "claimed");
    f.config.allowedTasks = ["T1"];
    f.config.lanes = {
      coordinator: { enabled: false },
      worker: { enabled: true },
    };
    await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config));
    const synthetic = {
      id: "T1",
      title: "Synthetic setup",
      owner: "worker",
      phase: "test",
      state: "assigned",
      documentedStatus: "assigned",
      goal: "Retry setup",
      dependencies: "",
      scheduling: { code: "ready", label: "ready" },
      allowed: true,
      markdown: "Synthetic",
      live: {
        task: "T1",
        assignment: {
          owner: "worker",
          baseCommit: base,
          at: new Date().toISOString(),
          text: "Synthetic setup retry",
        },
        claim: {
          branch: "synthetic-claimed",
          worktree: checkout,
          at: new Date().toISOString(),
        },
        status: null,
        accepted: null,
      },
    };
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal, {
      readBoard: async (root) => {
        const actual = await snapshot(root);
        actual.tasks.push(synthetic);
        return actual;
      },
    });
    try {
      await until(async () => {
        try {
          return Object.values((await f.load()).records).some(
            (r) => r.lane === "worker" && r.status === "paused",
          );
        } catch {
          return false;
        }
      });
      const failed = Object.values((await f.load()).records).find(
        (r) => r.lane === "worker",
      );
      expect(failed?.cwd).toBe("");
      // The cause is recorded, not just that something failed.
      expect(failed?.reason).toMatch(
        /^Task checkout failed: the claimed worktree is gone: /,
      );
      expect(failed?.reason).toContain("git worktree prune");
      await mkdir(join(f.root, ".crewplane-local"), { recursive: true });
      execFileSync(
        "git",
        ["worktree", "add", "-b", "synthetic-claimed", checkout, base],
        { cwd: f.root, stdio: "pipe" },
      );
      await f.command("retry", "worker");
      await until(async () =>
        Object.values((await f.load()).records).some(
          (r) => r.lane === "worker" && r.status === "idle" && !!r.sessionId,
        ),
      );
      const resumed = Object.values((await f.load()).records).find(
        (r) => r.lane === "worker",
      );
      expect(resumed?.key).toBe(failed?.key);
      expect(resumed?.cwd).toBe(checkout);
      expect(resumed?.sessionId).toBe("00000000-0000-4000-8000-000000000001");
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("keeps distinct notice-only coordinator waiting turns idle", () =>
  withEnv(async () => {
    const f = await fixture("waiting");
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal);
    try {
      await until(async () => {
        try {
          return (
            (await f.load()).records["coordinator:control"]?.status === "idle"
          );
        } catch {
          return false;
        }
      });
      for (const [index, text] of [
        "Synthetic operator routing notice",
        "Synthetic watchdog attention notice",
      ].entries()) {
        await f.command("nudge", "coordinator", text);
        await until(async () => {
          const record = (await f.load()).records["coordinator:control"];
          return (
            (record?.runs.length ?? 0) === index + 2 &&
            record?.status !== "running"
          );
        });
        const record = (await f.load()).records["coordinator:control"];
        expect(record?.status).toBe("idle");
        expect(record?.noProgress).toBe(1);
        expect(record?.pauseKind).toBeUndefined();
        expect(record?.finalState).toBe("waiting");
      }
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("honors a stop submitted with the previous generation during the first startup save", () =>
  withEnv(async () => {
    const f = await fixture();
    const old = initialState();
    old.generation = "previous-generation";
    await writeFile(join(f.directory, "state.json"), JSON.stringify(old));
    const { publishJson } = await import("../io.ts");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false,
      writes = 0,
      reads = 0;
    const running = serve(f.config, f.directory, new AbortController().signal, {
      writeState: async (path, value) => {
        if (++writes === 1) {
          entered = true;
          await barrier;
        }
        await publishJson(path, value);
      },
      readBoard: async (root) => {
        reads++;
        return snapshot(root);
      },
    });
    try {
      await until(async () => entered);
      expect(reads).toBe(0);
      await mkdir(join(f.directory, "commands"), { recursive: true });
      await writeFile(
        join(f.directory, "commands/33333333-3333-4333-8333-333333333333.json"),
        JSON.stringify({
          action: "stop",
          generation: old.generation,
          at: new Date().toISOString(),
        }),
      );
      release();
      await running;
      const stopped = await f.load();
      expect(stopped.running).toBe(false);
      expect(stopped.draining).toBe(true);
      expect(Object.keys(stopped.records)).toHaveLength(0);
    } finally {
      release();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("keeps verified deadline cleanup retryable after a TERM-ignoring leader requires KILL", () =>
  withEnv(async () => {
    const f = await fixture();
    await writeFile(
      f.config.binary,
      `#!/usr/bin/env node
process.on('SIGTERM',()=>{});
for await(const chunk of process.stdin){}
console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));
setInterval(()=>{},1000);
`,
      { mode: 0o700 },
    );
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal, {
      runTimeoutMs: 750,
      cleanupGraceMs: 80,
      stdioGraceMs: 80,
    });
    try {
      await until(async () => {
        try {
          return (
            (await f.load()).records["coordinator:control"]?.status === "paused"
          );
        } catch {
          return false;
        }
      });
      const record = (await f.load()).records["coordinator:control"];
      expect(record?.sessionId).toBe("00000000-0000-4000-8000-000000000001");
      expect(record?.reason).toBe("Time budget reached");
      expect(record?.cleanupUnverified).toBeUndefined();
      expect(record?.pid).toBeUndefined();
      expect(record?.processGroupId).toBeUndefined();
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("blocks a replacement lane while the same task retains unverified native ownership", () =>
  withEnv(async () => {
    const f = await fixture();
    f.config.allowedTasks = ["T1"];
    f.config.lanes = {
      coordinator: { enabled: false },
      replacement: { enabled: true },
    };
    await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config));
    const initial = initialState();
    initial.records.former = {
      key: "former",
      lane: "former",
      task: "T1",
      cwd: f.root,
      status: "paused",
      pauseKind: "failure",
      reason: "Unverified prior descendants",
      cleanupUnverified: true,
      seen: [],
      runs: [],
      noProgress: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    await writeFile(join(f.directory, "state.json"), JSON.stringify(initial));
    let reads = 0;
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal, {
      readBoard: async (root) => {
        const board = await snapshot(root);
        reads++;
        board.tasks.push({
          id: "T1",
          title: "Synthetic reassignment",
          owner: "replacement",
          phase: "test",
          state: "assigned",
          documentedStatus: "assigned",
          goal: "Preserve old ownership",
          dependencies: "",
          scheduling: { code: "ready", label: "ready" },
          allowed: true,
          markdown: "Synthetic",
          live: {
            task: "T1",
            assignment: {
              owner: "replacement",
              baseCommit: "b".repeat(40),
              at: new Date().toISOString(),
              text: "Synthetic replacement",
            },
            claim: null,
            status: null,
            accepted: null,
          },
        });
        return board;
      },
    });
    try {
      await until(async () => reads >= 3);
      expect(
        Object.values((await f.load()).records).some(
          (record) => record.lane === "replacement",
        ),
      ).toBe(false);
      expect((await f.load()).records.former?.cleanupUnverified).toBe(true);
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("rejects invalid native argv before ownership, trace creation or private-mask change", () =>
  withEnv(async () => {
    const f = await fixture();
    f.config.lanes.coordinator = {
      enabled: true,
      model: "synthetic\0invalid-argv",
    };
    await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config));
    const priorMask = process.umask();
    try {
      await expect(
        serve(f.config, f.directory, new AbortController().signal),
      ).rejects.toThrow("Invalid Codex model identifier");
      expect(process.umask()).toBe(priorMask);
      // Validation now precedes acquisition, write-ahead state and trace creation.
      await expect(access(join(f.directory, "state.json"))).rejects.toThrow();
      await expect(access(join(f.directory, "watcher.lock"))).rejects.toThrow();
    } finally {
      process.umask(priorMask);
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("keeps supervising when a task carries invalid scheduling metadata", () =>
  withEnv(async () => {
    const f = await fixture();
    f.config.allowedTasks = ["T1"];
    await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config));
    let reads = 0;
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal, {
      readBoard: async (root) => {
        const board = await snapshot(root);
        reads++;
        board.tasks.push({
          id: "T1",
          title: "Synthetic invalid metadata",
          owner: "coordinator",
          phase: "test",
          state: "assigned",
          documentedStatus: "assigned",
          goal: "Exercise invalid input",
          dependencies: "",
          scheduling: { code: "ready", label: "ready" },
          allowed: true,
          markdown: "Synthetic",
          live: {
            task: "T1",
            assignment: {
              owner: "coordinator",
              baseCommit: "b".repeat(40),
              at: new Date().toISOString(),
              text: "Synthetic",
            },
            claim: null,
            status: null,
            accepted: null,
            scheduling: { version: 99 },
          },
        } as unknown as (typeof board.tasks)[number]);
        return board;
      },
    });
    try {
      await until(async () => reads >= 3);
      const state = await f.load();
      expect(state.running).toBe(true);
      expect(state.draining).toBe(false);
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

/**
 * A native group that outlives its leader (the run's cleanup could not verify it)
 * leaves a paused record that still holds pid/processGroupId. The loop-top
 * recheck clears that identity on ESRCH, and only then may the operator
 * acknowledge cleanup; until then ownership stays live.
 */
async function retainedGroupScenario(
  f: Awaited<ReturnType<typeof fixture>>,
  setGroup: (state: "alive" | "dead") => void,
  options: Parameters<typeof serve>[3],
) {
  const controller = new AbortController();
  const running = serve(f.config, f.directory, controller.signal, {
    cleanupGraceMs: 40,
    stdioGraceMs: 40,
    ...options,
  });
  const control = async () => (await f.load()).controlLog?.at(-1)?.code;
  const record = async () => (await f.load()).records["coordinator:control"];
  const confirm = async (id: string) =>
    writeFile(
      join(f.directory, `commands/${id}.json`),
      JSON.stringify({
        action: "retry",
        lane: "coordinator",
        confirmCleanup: true,
        text: "Synthetic operator verified the group is gone",
        generation: (await f.load()).generation,
        at: new Date().toISOString(),
      }),
    );
  try {
    await until(async () => {
      try {
        const r = await record();
        return r?.status === "paused" && !!r.pid && !!r.processGroupId;
      } catch {
        return false;
      }
    });
    const generation = (await f.load()).generation;
    // Live group: neither a plain retry nor a cleanup confirmation is accepted.
    await f.command("retry");
    await until(async () => (await control()) === "CLEANUP_UNVERIFIED");
    await confirm("33333333-3333-4333-8333-333333333333");
    await until(async () => (await control()) === "LIVE_OWNERSHIP");
    expect((await record())?.pid).toBeGreaterThan(0);
    expect((await record())?.status).toBe("paused");
    // The group disappears: identity is cleared by the next loop, not a restart.
    setGroup("dead");
    await until(async () => (await record())?.pid === undefined);
    expect((await record())?.processGroupId).toBeUndefined();
    const after = await f.load();
    expect(after.generation).toBe(generation);
    expect(after.running).toBe(true);
    expect(after.records["coordinator:control"]?.status).toBe("paused");
    await confirm("44444444-4444-4444-8444-444444444444");
    await until(async () => (await control()) === "CLEANUP_ACKNOWLEDGED");
    await until(async () => (await record())?.status === "idle");
  } finally {
    controller.abort();
    await running;
    await rm(f.root, { recursive: true, force: true });
  }
}

it("clears a retained process group in the loop once it is gone, then accepts cleanup confirmation", () =>
  withEnv(async () => {
    const f = await fixture();
    let group: Liveness = "alive";
    await retainedGroupScenario(f, (state) => (group = state), {
      probe: (target) => (target < 0 ? group : probeProcess(target)),
    });
  }));

it("treats EPERM from the group probe as not proven dead until ESRCH", () =>
  withEnv(async () => {
    const f = await fixture();
    let code: "EPERM" | "ESRCH" = "EPERM";
    const kill = process.kill.bind(process);
    const spy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0 && signal === 0)
          throw Object.assign(new Error(code), { code });
        return kill(pid, signal as NodeJS.Signals);
      });
    try {
      await retainedGroupScenario(
        f,
        (state) => {
          code = state === "dead" ? "ESRCH" : "EPERM";
        },
        {},
      );
    } finally {
      spy.mockRestore();
    }
  }));

it("accepts the first proof that a group is gone, even if a later probe is inconclusive", () =>
  withEnv(async () => {
    const f = await fixture();
    const controller = new AbortController();
    let probes = 0;
    const running = serve(f.config, f.directory, controller.signal, {
      cleanupGraceMs: 200,
      stdioGraceMs: 40,
      // Present, then proven gone once, then never provable again.
      probe: (target) => {
        if (target > 0) return probeProcess(target);
        probes++;
        return probes === 2 ? "dead" : "unknown";
      },
    });
    const record = async () => (await f.load()).records["coordinator:control"];
    try {
      await until(async () => {
        try {
          return !!(await record())?.finishedAt;
        } catch {
          return false;
        }
      });
      expect((await record())?.reason).not.toContain("Result handling failed");
      expect((await record())?.processGroupId).toBeUndefined();
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

/** Runs one harness script until the coordinator pauses, then stops. */
const failedRun = async (
  script: string,
  options: Parameters<typeof serve>[3] = {},
  prepare: (f: Awaited<ReturnType<typeof fixture>>) => unknown = () => {},
) => {
  const f = await fixture();
  await writeFile(f.config.binary, `#!/usr/bin/env node\n${script}`, {
    mode: 0o700,
  });
  await prepare(f);
  const controller = new AbortController();
  const running = serve(f.config, f.directory, controller.signal, options);
  try {
    await until(async () => {
      try {
        return (
          (await f.load()).records["coordinator:control"]?.status === "paused"
        );
      } catch {
        return false;
      }
    });
  } finally {
    controller.abort();
    await running;
  }
  return {
    ...f,
    record: (await f.load()).records["coordinator:control"],
    logs:
      existsSync(join(f.directory, "failure-logs")) &&
      statSync(join(f.directory, "failure-logs")).isDirectory()
        ? readdirSync(join(f.directory, "failure-logs"))
        : [],
  };
};
const drain = "for await (const chunk of process.stdin) {}\n";

it("keeps a failed run's error output in a private log, without the credentials it was given", () =>
  withEnv(async () => {
    vi.stubEnv("SYNTHETIC_TOKEN", "synthetic-credential-value");
    const f = await failedRun(
      `${drain}process.stderr.write("SENTINEL cause " + process.env.SYNTHETIC_TOKEN + "\\n", () => process.exit(7));\n`,
      {},
      ({ config }) => {
        const lane = config.lanes.coordinator;
        if (lane) lane.passEnv = ["SYNTHETIC_TOKEN"];
      },
    );
    try {
      expect(f.logs).toEqual([`${f.record?.runId}.log`]);
      const name = `failure-logs/${f.logs[0]}`;
      expect(f.record?.failureLog).toBe(name);
      expect(f.record?.reason).toBe(
        `CLI run failed (exit code 7); see ${name} in the control directory`,
      );
      const path = join(f.directory, name);
      const text = await readFile(path, "utf8");
      expect(text).toContain("SENTINEL cause [credential removed]\n");
      expect(text).not.toContain("synthetic-credential-value");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(f.directory, "failure-logs")).mode & 0o777).toBe(
        0o700,
      );
      // Nowhere else: not the state, and nothing in the project.
      expect(
        await readFile(join(f.directory, "state.json"), "utf8"),
      ).not.toContain("SENTINEL");
      expect(() =>
        execFileSync("grep", ["-rl", "SENTINEL cause", ".crewplane-state"], {
          cwd: f.root,
          stdio: "pipe",
        }),
      ).toThrow();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("names the signal that ended a run", () =>
  withEnv(async () => {
    const f = await failedRun(
      `${drain}process.kill(process.pid, "SIGKILL");\n`,
    );
    try {
      expect(f.record?.reason).toBe(
        "CLI run failed (signal SIGKILL); it wrote no error output",
      );
      expect(f.record?.exitSignal).toBe("SIGKILL");
      expect(f.logs).toEqual([]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("keeps the error output of a run that reached its time limit", () =>
  withEnv(async () => {
    const f = await failedRun(
      `process.stderr.write("waiting for the network\\n");setInterval(()=>{},1000);\n`,
      { runTimeoutMs: 1500, cleanupGraceMs: 500 },
    );
    try {
      expect(f.record?.reason).toMatch(
        /^Time budget reached; see failure-logs\/.*\.log in the control directory$/,
      );
      expect(f.logs).toHaveLength(1);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("records the failure even when its log cannot be written", () =>
  withEnv(async () => {
    const f = await failedRun(
      `${drain}process.stderr.write("cause\\n", () => process.exit(7));\n`,
      {},
      ({ directory }) => writeFile(join(directory, "failure-logs"), ""),
    ).catch((error) => error);
    expect(f).not.toBeInstanceOf(Error);
    try {
      expect(f.record.reason).toBe(
        "CLI run failed (exit code 7); its error output could not be kept",
      );
      expect(f.record.failureLog).toBeUndefined();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("keeps nothing from a run that succeeds", () =>
  withEnv(async () => {
    const f = await fixture();
    const script = await readFile(f.config.binary, "utf8");
    await writeFile(
      f.config.binary,
      script.replace("const args", "console.error('chatter');\nconst args"),
    );
    const controller = new AbortController();
    const running = serve(f.config, f.directory, controller.signal);
    try {
      await until(async () => {
        try {
          const record = (await f.load()).records["coordinator:control"];
          return !!record?.finishedAt && record.status !== "running";
        } catch {
          return false;
        }
      });
      expect((await f.load()).records["coordinator:control"]?.exitCode).toBe(0);
      expect(existsSync(join(f.directory, "failure-logs"))).toBe(false);
    } finally {
      controller.abort();
      await running;
      await rm(f.root, { recursive: true, force: true });
    }
  }));

it("records how each run itself ended, apart from the pause that follows", () =>
  withEnv(async () => {
    const result = (state: string) =>
      `import {writeFileSync} from 'node:fs';\n${drain}const args=process.argv.slice(2);\nconsole.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000001'}));\nwriteFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({state:'${state}',summary:'Synthetic'}));\nconsole.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));\n`;
    const cases: Array<[string, string, Parameters<typeof serve>[3]?]> = [
      ["failed", `${drain}process.exit(7);\n`],
      ["failed", `${drain}process.exit(0);\n`],
      [
        "timed-out",
        "setInterval(()=>{},1000);\n",
        { runTimeoutMs: 100, cleanupGraceMs: 500 },
      ],
      ["decision", result("needs_operator")],
      // Held while it ran: it finished, and the agent pauses all the same.
      ["finished", `setTimeout(()=>{},2500);\n${result("waiting")}`],
    ];
    for (const [outcome, script, options] of cases) {
      const f =
        outcome === "finished"
          ? await heldRun(script)
          : await failedRun(script, options);
      try {
        const trace = JSON.parse(
          await readFile(
            join(
              f.root,
              ".crewplane-state/operational-traces",
              `${f.record?.runId}.meta.json`,
            ),
            "utf8",
          ),
        );
        expect([trace.status, trace.outcome]).toEqual(["paused", outcome]);
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    }
  }));

/** A run the operator put on hold while it was working. */
const heldRun = async (script: string) => {
  const f = await fixture();
  await writeFile(f.config.binary, `#!/usr/bin/env node\n${script}`, {
    mode: 0o700,
  });
  const controller = new AbortController();
  const running = serve(f.config, f.directory, controller.signal);
  const record = async () =>
    (await f.load().catch(() => null))?.records["coordinator:control"];
  try {
    await until(async () => (await record())?.status === "running");
    await f.command("pause");
    await until(async () => (await record())?.status === "paused");
  } finally {
    controller.abort();
    await running;
  }
  return { ...f, record: await record() };
};
