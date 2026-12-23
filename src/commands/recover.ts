import { join } from "node:path";
import { commandHelp } from "../help.ts";
import { invalidPrivateState, readPrivateJson } from "../private-json.ts";
import { recoverControl } from "../recover.ts";
import { type Invocation, output } from "./shared.ts";

export async function recoverCommand(invocation: Invocation) {
  const { controlDir, rest } = invocation;
  const ignorePids: number[] = [];
  let confirmed = false;
  for (let i = 0; i < rest.length; i += 2) {
    const next = rest[i + 1] ?? "";
    if (rest[i] === "--confirm" && next === "true" && !confirmed)
      confirmed = true;
    else if (
      rest[i] === "--ignore-pid" &&
      /^[1-9]\d{0,9}$/.test(next) &&
      Number(next) > 1
    )
      ignorePids.push(Number(next));
    else
      throw new Error(
        `Invalid command options: use --confirm true or --ignore-pid PID\n${commandHelp("recover")}`,
      );
  }
  const report = await recoverControl({
    control: controlDir,
    confirmed,
    ignorePids,
  });
  if (readPrivateJson(join(controlDir, "config.json")).kind === "invalid")
    console.error(
      `crewplane: ${invalidPrivateState(join(controlDir, "config.json"))}`,
    );
  return output(report);
}
