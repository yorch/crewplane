import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultPolicy } from "../project.ts";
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
    next: ["crewplane setup", "crewplane doctor", "crewplane start"],
  });
}
