import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      opened.set(fd, String(args[0]));
      return fd;
    },
    fsyncSync: (fd: number) => {
      calls.push(`sync ${opened.get(fd)}`);
      fs.fsyncSync(fd);
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      expect(args[2]).toMatchObject({ flush: true });
      calls.push("flush-file");
      fs.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      calls.push("rename");
      fs.renameSync(...args);
    },
  };
});

import { ownedRunsDirectory, recordOwnedRun } from "./run-ownership.ts";

it("persists the directory entries of an ownership record before it returns", () => {
  const control = mkdtempSync(join(tmpdir(), "crewplane-owned-durable-"));
  try {
    const directory = ownedRunsDirectory(control);
    const run = {
      version: 1 as const,
      runId: "run-1",
      lane: "worker",
      task: null,
      pid: null,
      identity: null,
      launchedAt: "2026-01-01T00:00:00.000Z",
    };
    const published = ["flush-file", "rename", `sync ${directory}`];
    recordOwnedRun(control, run);
    expect(calls).toEqual([`sync ${control}`, ...published]);
    calls.length = 0;
    recordOwnedRun(control, { ...run, pid: 7 });
    expect(calls).toEqual(published);
    expect(readdirSync(directory)).toEqual(["run-1.json"]);
    expect(
      JSON.parse(readFileSync(join(directory, "run-1.json"), "utf8")).pid,
    ).toBe(7);
  } finally {
    rmSync(control, { recursive: true, force: true });
  }
});
