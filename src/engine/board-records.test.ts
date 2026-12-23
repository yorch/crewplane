import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { controlDirectory } from "../control.ts";
import { main } from "./agents.mjs";

let dir: string;
let root: string;
let worker: string;
let store: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const tamper = (file: string, value: unknown) =>
  writeFileSync(join(store, file), JSON.stringify(value));
const edit = (file: string, change: object) =>
  tamper(file, {
    ...JSON.parse(readFileSync(join(store, file), "utf8")),
    ...change,
  });
const run = (cwd: string, line: string, text?: string) =>
  main([...line.split(" "), ...(text ? ["--text", text] : [])], cwd);
const claim = () => run(worker, "claim --agent builder --task T1");
const status = (state: string) =>
  run(worker, `status --agent builder --task T1 --state ${state}`, "Note");

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-records-")));
  root = join(dir, "repo");
  worker = join(dir, "worker");
  mkdirSync(join(root, "tasks"), { recursive: true });
  writeFileSync(join(root, "tasks/T1.md"), "# One\nOwner: builder.\n");
  git(root, "init", "-q", "--initial-branch=main");
  git(root, "config", "user.name", "Synthetic Test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture baseline");
  git(root, "worktree", "add", "-qb", "worker", worker);
  ({ store } = (await main(["init"], root)) as { store: string });
  await run(
    root,
    "assign --agent coordinator --task T1 --owner builder --ref HEAD",
    "Synthetic assignment",
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a board record that is JSON but not the record it should be", () => {
  it("is named when it holds nothing", async () => {
    tamper("repository.json", null);
    await expect(run(root, "board")).rejects.toMatchObject({
      code: "RECORD_UNREADABLE",
      message:
        "Unreadable record repository.json (not a JSON object); inspect it",
    });
  });

  it("never passes for a missing acceptance", async () => {
    await claim();
    tamper("tasks/T1/accepted.json", false);
    await expect(status("working")).rejects.toThrow(
      "Unreadable board record tasks/T1/accepted.json (not a JSON object); inspect it",
    );
  });

  it("is named when the message a reply answers holds nothing", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    tamper(`messages/${id}.json`, null);
    await expect(
      run(
        root,
        `send --agent coordinator --to builder --kind answer --reply-to ${id}`,
        "Reply",
      ),
    ).rejects.toThrow(
      `Unreadable board record messages/${id}.json (not a JSON object); inspect it`,
    );
  });

  it("is named when its commit is not text", async () => {
    edit("tasks/T1/assignment.json", { baseCommit: 7 });
    await expect(claim()).rejects.toThrow(
      "Unreadable board record tasks/T1/assignment.json (its commit is not text); inspect it",
    );
    expect(readdirSync(join(store, "tasks/T1"))).toEqual(["assignment.json"]);
  });

  it("does not hide the board from the views that report it", async () => {
    tamper("tasks/T1/status.json", 5);
    expect(await run(root, "board")).toMatchObject({ tasks: [{ status: 5 }] });
    expect(await run(root, "brief")).toMatchObject({
      tasks: [{ owner: "builder", state: "assigned", commit: null }],
    });
  });
});

it("refuses to claim or release past an invalid supervisor run record", async () => {
  const control = controlDirectory(root);
  mkdirSync(control, { recursive: true, mode: 0o700 });
  try {
    for (const records of [{ builder: null }, "running"]) {
      writeFileSync(join(control, "state.json"), JSON.stringify({ records }), {
        mode: 0o600,
      });
      const invalid =
        "Supervisor control state holds an invalid run record; run crewplane doctor";
      await expect(claim()).rejects.toThrow(invalid);
      await expect(
        run(root, "release --agent coordinator --task T1", "Abandoned"),
      ).rejects.toThrow(invalid);
    }
  } finally {
    rmSync(control, { recursive: true, force: true });
  }
});
