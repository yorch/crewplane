import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assignCommand,
  coordinatorOf,
  defaultImplementerId,
  defaultPolicy,
} from "../project.ts";
import { type Invocation, output } from "./shared.ts";

export async function initCommand(invocation: Invocation) {
  const { policy, rest, root, store } = invocation;
  if (rest.length) throw new Error("init takes no options");
  try {
    await writeFile(
      join(root, "crewplane.json"),
      `${JSON.stringify(defaultPolicy, null, 2)}\n`,
      { flag: "wx" },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await mkdir(join(root, policy.tasksPath), { recursive: true });
  return output({
    version: 1,
    root,
    store,
    configuration: "crewplane.json",
    running: false,
    next: [
      `write a task card such as ${policy.tasksPath}/T1.md with a line \`Owner: ${defaultImplementerId}\``,
      `git add crewplane.json ${policy.tasksPath} && git commit -m "Add Crewplane policy and a first task"`,
      "crewplane setup",
      assignCommand(coordinatorOf(policy), "T1", defaultImplementerId),
      "crewplane doctor",
      "crewplane start",
    ],
  });
}
