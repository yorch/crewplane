import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { checkControlDirectory } from "./control.ts";
import { abandonRun } from "./engine/control-policy.ts";
import { emptyState } from "./engine/supervisor.ts";
import { acquire } from "./engine/watch.ts";
import { publishJson, syncDirectory } from "./io.ts";
import { invalidPrivateState, readPrivateJson } from "./private-json.ts";
import {
  assertNoUnsupervisedRuns,
  findUnsupervisedRuns,
  forgetOwnedRun,
  usableState,
} from "./run-ownership.ts";

/**
 * The two dead ends only a person can decide: a `state.json` that cannot be
 * used, and a recorded PID that now belongs to another program. It takes the
 * supervisor lease, never touches a process, deletes nothing it cannot read,
 * and starts nothing. What a damaged state knew (holds, pauses, run counts,
 * sessions) is lost, so the fresh one holds every agent.
 */
export async function recoverControl(options: {
  control: string;
  confirmed: boolean;
  ignorePids: number[];
}) {
  const { control, confirmed, ignorePids } = options;
  if (!checkControlDirectory(control))
    throw new Error("No supervisor has run for this project; nothing to do");
  let release: Awaited<ReturnType<typeof acquire>>;
  try {
    release = await acquire(control);
  } catch (error) {
    throw new Error(
      `Stop the supervisor before recovery: ${error instanceof Error ? error.message : "its lease is held"}`,
    );
  }
  try {
    const found = readPrivateJson(join(control, "state.json"));
    const state = usableState(control);
    const earlier = findUnsupervisedRuns(
      control,
      Object.values(state?.records ?? {}),
    );
    const disowned: number[] = [];
    for (const pid of ignorePids) {
      const runs = earlier.runs.filter((run) => run.pid === pid);
      if (!runs.length)
        throw new Error(`PID ${pid} is not recorded as a running agent`);
      if (runs.some((run) => run.verified))
        throw new Error(
          `PID ${pid} is an agent Crewplane launched; end it with \`crewplane cancel --all true\``,
        );
    }
    for (const pid of ignorePids) {
      for (const record of Object.values(state?.records ?? {}))
        if (state && (record.processGroupId ?? record.pid) === pid)
          abandonRun(
            state,
            record,
            "The operator found that this run's process is gone; inspect the worktree and retry explicitly",
          );
      if (state) await publishJson(join(control, "state.json"), state);
      for (const run of earlier.runs)
        if (run.pid === pid && run.runId)
          await forgetOwnedRun(control, run.runId);
      disowned.push(pid);
    }
    assertNoUnsupervisedRuns({
      runs: earlier.runs.filter((run) => !disowned.includes(run.pid)),
      damaged: earlier.damaged,
    });
    const damaged = [
      ...(found.kind !== "absent" && !state ? ["state.json"] : []),
      ...(readPrivateJson(join(control, "desired.json")).kind === "invalid"
        ? ["desired.json"]
        : []),
    ];
    if (!damaged.length)
      return {
        version: 1,
        status: disowned.length ? "disowned" : "nothing-to-recover",
        ignoredPids: disowned,
        setAside: [],
      };
    if (!confirmed)
      throw new Error(
        `${damaged.map((name) => invalidPrivateState(join(control, name))).join(". ")}. No agent of an earlier supervisor is running. If you can repair or restore ${damaged.length === 1 ? "the file" : "the files"} from a backup, do that instead. \`crewplane recover --confirm true\` sets ${damaged.length === 1 ? "it" : "them"} aside (nothing is deleted)${damaged.includes("state.json") ? " and starts a new state: holds, failure and decision pauses, run counts and agent sessions are lost, so every agent is held until `crewplane resume --all true`" : ""}`,
      );
    const suffix = `unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const setAside: string[] = [];
    for (const name of damaged) {
      let to = join(control, `${name}.${suffix}`);
      if (existsSync(to)) to = `${to}-${randomUUID()}`;
      await rename(join(control, name), to);
      setAside.push(to);
    }
    if (damaged.includes("state.json"))
      await publishJson(join(control, "state.json"), {
        ...emptyState(),
        version: 2,
        checkedAt: new Date().toISOString(),
        instanceHeld: true,
      });
    await syncDirectory(control);
    return {
      version: 1,
      status: "recovered",
      ignoredPids: disowned,
      setAside,
      ...(damaged.includes("state.json")
        ? {
            held: "all",
            next: [
              "inspect the worktrees and the board for work that was under way",
              "crewplane start",
              "crewplane resume --all true",
            ],
          }
        : {}),
    };
  } finally {
    await release();
  }
}
