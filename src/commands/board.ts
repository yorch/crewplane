import { snapshot } from "../board.ts";
import type { Board } from "../contracts.ts";
import { notAllowedNotice } from "../engine/scheduling.ts";
import { agents, type Invocation, notAllowedTasks, output } from "./shared.ts";

/** `agents ...`: the coordination commands agents use themselves. */
export async function agentsCommand(invocation: Invocation) {
  const { directory, requested, rest, root } = invocation;
  const result = await agents(rest, requested);
  if (["assign", "schedule"].includes(rest[0] ?? "")) {
    const id = rest[rest.indexOf("--task") + 1] ?? "";
    if ((await notAllowedTasks(root, directory, id)).includes(id))
      console.error(`crewplane: ${notAllowedNotice([id])}`);
  }
  return output(result);
}

/** `task list` */
export async function taskListCommand(invocation: Invocation) {
  const { root } = invocation;
  const board = (await agents(["board"], root)) as Board;
  // Cards nobody was assigned yet are no board records; name them too.
  const known = new Set(board.tasks.map((task) => task.task));
  const cards = await snapshot(root).catch(() => null);
  return output({
    ...board,
    unassigned:
      cards?.tasks
        .filter((task) => task.state === "todo" && !known.has(task.id))
        .map(({ id, title, owner }) => ({ task: id, title, owner })) ?? null,
  });
}

/** `agent list` */
export async function agentListCommand(invocation: Invocation) {
  const { root } = invocation;
  return output((await snapshot(root)).headless);
}
