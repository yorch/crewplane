import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { controlDirectory } from "../control.ts";
import { main } from "./agents.ts";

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
      message: `Unreadable record repository.json (not a JSON object); inspect it: ${store}/repository.json. Restore it from a backup if you have one. Otherwise make sure that it belongs to this project and rename it by adding .unreadable to its name: the next command in the primary checkout writes it again`,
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

/** Each printed step, carried out as printed on a damaged record. */
describe("the way on that a damaged record names", () => {
  const scoped = (text: string) =>
    main(["scope", ...as("coordinator"), "--paths-json", text], root);
  const as = (agent: string) => ["--agent", agent, "--task", "T1"];
  const damage = async (file: string) => {
    const path = join(store, file);
    writeFileSync(path, "{");
    const error = await run(root, "board").then(
      () => "",
      (e: Error) => e.message,
    );
    expect(error).toContain(`inspect it: ${path}. Restore it from a backup`);
    expect(error).toContain("rename it by adding .unreadable to its name");
    renameSync(path, `${path}.unreadable`);
    return error;
  };
  const task = async () =>
    ((await run(root, "board")) as { tasks: Array<Record<string, unknown>> })
      .tasks[0];

  it("loses only the message, and asks for its answer again", async () => {
    const ask =
      "send --agent builder --to coordinator --kind question --task T1";
    const { id } = (await run(root, ask, "Which?")) as { id: string };
    const answer = (await run(
      root,
      `send --agent coordinator --to builder --kind answer --task T1 --reply-to ${id}`,
      "This",
    )) as { id: string };
    expect(await damage(`messages/${answer.id}.json`)).toContain(
      "only this message is lost",
    );
    expect(await run(root, "board")).toMatchObject({
      messages: [{ id }],
      unanswered: [{ id }],
      tasks: [{ task: "T1" }],
    });
  });

  it("puts back an assignment, a claim and a report", async () => {
    await claim();
    await status("working");
    expect(await damage("tasks/T1/assignment.json")).toContain(
      "crewplane agents assign",
    );
    expect(await task()).toBeUndefined();
    await run(
      root,
      "assign --agent coordinator --task T1 --owner builder --ref HEAD",
      "Again",
    );
    expect(await damage("tasks/T1/claim.json")).toContain("same worktree");
    await claim();
    expect(await damage("tasks/T1/status.json")).toContain("agents status");
    await status("working");
    expect(await task()).toMatchObject({
      claim: { worktree: worker },
      status: { state: "working" },
    });
  });

  it("puts back the scope and the schedule", async () => {
    await scoped('["src"]');
    expect(await damage("tasks/T1/scope.json")).toContain("agents scope");
    await scoped('["src"]');
    const schedule =
      "schedule --agent coordinator --task T1 --priority low --dependencies-json []";
    await run(root, schedule);
    expect(await damage("tasks/T1/metadata.json")).toContain(
      "no longer wait for its dependencies",
    );
    await run(root, schedule);
    expect(await task()).toMatchObject({
      scope: { paths: ["src"] },
      scheduling: { priority: "low" },
    });
  });

  it("puts back an acceptance, even after more work was integrated", async () => {
    await claim();
    writeFileSync(join(worker, "new.txt"), "new\n");
    git(worker, "add", ".");
    git(worker, "commit", "-qm", "feat: new");
    await run(
      worker,
      "status --agent builder --task T1 --state ready --commit HEAD",
      "Done",
    );
    writeFileSync(join(root, ".git/info/exclude"), ".crewplane-state/\n");
    git(root, "merge", "-q", "--ff-only", "worker");
    const accept = "accept --agent coordinator --task T1 --commit HEAD";
    await run(root, accept, "Accepted");
    git(root, "commit", "-q", "--allow-empty", "-m", "test: later");
    expect(await damage("tasks/T1/accepted.json")).toContain(
      "Do not just remove it",
    );
    await run(root, accept, "Accepted again");
    expect(await task()).toMatchObject({ accepted: { task: "T1" } });
  });

  it("puts back a squash acceptance from the commit that brought it in", async () => {
    await claim();
    writeFileSync(join(worker, "new.txt"), "new\n");
    git(worker, "add", ".");
    git(worker, "commit", "-qm", "feat: new");
    await run(
      worker,
      "status --agent builder --task T1 --state ready --commit HEAD",
      "Done",
    );
    writeFileSync(join(root, ".git/info/exclude"), ".crewplane-state/\n");
    const base = git(root, "rev-parse", "HEAD").toString().trim();
    git(root, "merge", "-q", "--squash", "worker");
    git(root, "commit", "-qm", "feat: squashed");
    const squashed = git(root, "rev-parse", "HEAD").toString().trim();
    const accept = `accept --agent coordinator --task T1 --commit HEAD --strategy squash --integration-base ${base}`;
    await run(root, accept, "Accepted");
    writeFileSync(join(root, "later.txt"), "later\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "test: later");
    expect(await damage("tasks/T1/accepted.json")).toContain(
      "`git switch --detach SHA`",
    );
    await expect(run(root, accept, "Accepted again")).rejects.toThrow(
      "Integrated changes differ",
    );
    git(root, "switch", "-q", "--detach", squashed);
    await run(root, accept, "Accepted again");
    git(root, "switch", "-q", "-");
    expect(await task()).toMatchObject({ accepted: { commit: squashed } });
  });

  it("is only to restore access when the record could not be opened", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const path = join(store, `messages/${id}.json`);
    symlinkSync(path, path);
    await expect(run(root, "board")).rejects.toThrow(
      `Unreadable board record messages/${id}.json (ELOOP); inspect it: ${path}. Restore access to it; do not remove it`,
    );
  });
});
