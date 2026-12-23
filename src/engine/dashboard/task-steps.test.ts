import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultPolicy } from "../../project.ts";
import { snapshot } from "../read-model.ts";
import { nextStep, unassignedRow } from "./app/task-next-core.js";
import { type AssignStep, taskSteps } from "./task-steps.ts";

// Every suggested command is run, by a shell and against the real board: the
// page must not show one that `agents` or git refuses.
let root = "";
const script = fileURLToPath(new URL("../agents.ts", import.meta.url));
const run = (command: string, cwd = root) =>
  execFileSync(
    "/bin/sh",
    ["-c", `crewplane() { shift; "$BUN" "$AGENTS" "$@"; }; ${command}`],
    {
      cwd,
      stdio: "pipe",
      encoding: "utf8",
      env: { ...process.env, BUN: process.execPath, AGENTS: script },
    },
  ).trim();
const commit = (path: string, text: string, cwd = root) => {
  writeFileSync(join(cwd, path), text);
  return run(
    `git add '${path}' && git commit -qm 'feat: ${path}' && git rev-parse HEAD`,
    cwd,
  );
};
const lanes = {
  coordinator: { enabled: true },
  builder: { enabled: true },
  reviewer: { enabled: true },
};
const step = async (id: string, extra: object = {}) => {
  const view = await snapshot(root);
  const owners = view.tasks.flatMap((t) =>
    t.live && !t.live.accepted
      ? [[t.id, t.live.assignment.owner] as [string, string]]
      : [],
  );
  for (const task of view.tasks) task.allowed = true;
  const steps = await taskSteps(root, view, {
    configured: { lanes },
    policy: defaultPolicy,
    runtime: null,
    taskOwners: new Map(owners),
    store: join(root, ".crewplane-state"),
    ...extra,
  } as unknown as Parameters<typeof taskSteps>[2]);
  const task = view.tasks.find((t) => t.id === id);
  return { found: steps[id], next: nextStep(task, steps[id]), steps };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crewplane-steps-"));
  run("git init -q --initial-branch=main");
  run("git config user.name Synthetic");
  run("git config user.email synthetic@example.invalid");
  mkdirSync(join(root, "tasks"));
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n.work/\n");
  writeFileSync(join(root, "shared.txt"), "one\n");
  commit("tasks/T1.md", "# T1: work\nOwner: builder.\n");
  run("git add . && git commit -qm 'chore: seed'");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Assigns T1, commits `path` on its own branch and submits it. */
async function submit(path = "work.txt") {
  const { next } = await step("T1");
  for (const { command } of next?.commands ?? []) run(command);
  const worktree = join(root, ".work");
  run(`git worktree add -q -b work '${worktree}'`);
  run("crewplane agents claim --agent builder --task T1", worktree);
  const sha = commit(path, "from the builder\n", worktree);
  run(
    `crewplane agents status --agent builder --task T1 --state ready --commit ${sha} --text done`,
    worktree,
  );
  return sha;
}
const accepted = async () =>
  (await snapshot(root)).tasks.find((t) => t.id === "T1")?.live?.accepted;

it("suggests an assignment that the board takes", async () => {
  const { found, next } = await step("T1");
  expect(found).toMatchObject({ kind: "assign", owner: "builder" });
  expect(next?.commands.map((c: { command: string }) => c.command)).toEqual([
    "crewplane agents assign --agent coordinator --task T1 --owner builder --ref HEAD --text 'Do what the task card says'",
  ]);
  run(next?.commands[0]?.command ?? "false");
  expect((await step("T1")).found).toBeUndefined();
});

it("asks the operator only when no coordinator is about to assign", async () => {
  const turn = async (extra: object) => {
    const { found, steps } = await step("T1", extra);
    return [(found as AssignStep).turn, unassignedRow({ taskSteps: steps })];
  };
  expect(await turn({})).toEqual(["coordinator", null]);
  expect(
    await turn({ runtime: { planning: { needed: true, taskIds: ["T1"] } } }),
  ).toEqual(["coordinator", null]);
  const [seen, row] = await turn({
    runtime: { planning: { needed: false, taskIds: ["T1"] } },
  });
  expect(seen).toBe("operator");
  expect(row).toMatchObject({ task: "T1", title: "T1 is not assigned" });
  expect(
    (
      await turn({
        configured: { lanes: { ...lanes, coordinator: { enabled: false } } },
      })
    )[0],
  ).toBe("operator");
});

it("suggests no assignment that would be refused", async () => {
  commit("tasks/T2.md", "# T2: second\nOwner: builder.\n");
  commit("tasks/T3.md", "# T3: third\nOwner: reviewer.\n");
  commit("tasks/T4.md", "# T4: fourth\nOwner: nobody.\n");
  writeFileSync(join(root, "tasks/T5.md"), "# T5: draft\nOwner: builder.\n");
  run((await step("T1")).next?.commands[0]?.command ?? "false");
  const { steps } = await step("T1");
  expect(Object.keys(steps)).toEqual(["T2"]);
  expect(steps.T2).toMatchObject({ busyWith: "T1" });
  expect(nextStep({ id: "T2" }, steps.T2)?.commands).toEqual([]);
});

it("follows the board's rules for a second task and for overlapping scopes", async () => {
  commit("tasks/T2.md", "# T2: second\nOwner: builder.\n");
  commit("tasks/T3.md", "# T3: third\nOwner: writer.\n");
  const scope = (task: string, path: string) =>
    run(
      `crewplane agents scope --agent coordinator --task ${task} --paths-json '["${path}"]'`,
    );
  const withWriter = {
    configured: { lanes: { ...lanes, writer: { enabled: true } } },
  };
  commit("tasks/T4.md", "# T4: no scope\nOwner: builder.\n");
  scope("T1", "src/one");
  scope("T2", "src/one/deep");
  scope("T3", "src/one");
  await submit();
  // T1 is submitted, but nothing proves that the two are apart.
  expect((await step("T4")).found).toMatchObject({ busyWith: "T1" });
  const overlapping = await step("T2", withWriter);
  expect(overlapping.found).toMatchObject({ overlapsWith: "T1" });
  expect(overlapping.next?.commands).toEqual([]);
  expect((await step("T3", withWriter)).found).toMatchObject({
    busyWith: null,
    overlapsWith: "T1",
  });
  scope("T2", "src/two");
  const { next } = await step("T2");
  expect(next?.commands).toHaveLength(1);
  run(next?.commands[0]?.command ?? "false");
  expect((await step("T2")).found).toBeUndefined();
}, 30000);

it("suggests a fast-forward while the main checkout has not moved", async () => {
  await submit();
  const { found, next } = await step("T1");
  expect(found).toMatchObject({ how: "ff", waiting: [], answered: null });
  for (const { command } of next?.commands ?? []) run(command);
  expect(await accepted()).toBeTruthy();
}, 30000);

it("suggests only the acceptance when it was merged already", async () => {
  const sha = await submit();
  run(`git merge -q --ff-only ${sha}`);
  const { found, next } = await step("T1");
  expect(found).toMatchObject({ how: "merged" });
  expect(next?.commands).toHaveLength(2);
  run(next?.commands.at(-1)?.command ?? "false");
  expect(await accepted()).toBeTruthy();
}, 30000);

it("suggests one new commit when the main checkout moved on in other files", async () => {
  await submit();
  commit("other.txt", "elsewhere\n");
  const { found, next } = await step("T1");
  expect(found).toMatchObject({ how: "squash" });
  const commands = (next?.commands ?? []).map(
    (c: { command: string }) => c.command,
  );
  for (const command of commands.slice(0, -1)) run(command);
  // Merged by hand but not accepted yet: the page still finds the way.
  const after = await step("T1");
  expect(after.found).toMatchObject({ how: "merged", strategy: "squash" });
  expect(after.next?.commands.at(-1)?.command).toBe(commands.at(-1));
  run(commands.at(-1) ?? "false");
  expect(await accepted()).toBeTruthy();
}, 30000);

it("sends the work back when the same file changed on both sides", async () => {
  await submit("shared.txt");
  commit("shared.txt", "from elsewhere\n");
  const { found, next } = await step("T1");
  expect(found).toMatchObject({ how: "rework" });
  expect(JSON.stringify(next?.commands)).not.toContain("agents accept");
  run(next?.commands.at(-1)?.command ?? "false");
  expect((await snapshot(root)).unanswered).toMatchObject([
    { from: "coordinator", to: "builder", kind: "request", task: "T1" },
  ]);
}, 30000);

it("names the review that is open and the one that was answered", async () => {
  const sha = await submit();
  const send = (args: string) =>
    JSON.parse(run(`crewplane agents send ${args}`)) as { id: string };
  const request = () =>
    send(
      `--agent coordinator --to reviewer --kind request --task T1 --commit ${sha} --text 'Review it'`,
    );
  const first = request();
  const answer = send(
    `--agent reviewer --to coordinator --kind answer --reply-to ${first.id} --text 'Looks right'`,
  );
  const second = request();
  const { found, next } = await step("T1");
  expect(found).toMatchObject({
    waiting: [{ id: second.id, reviewer: "reviewer" }],
    answered: { id: answer.id, reviewer: "reviewer" },
  });
  expect(next?.text).toMatch(/^A review is still open\. /);
}, 30000);
