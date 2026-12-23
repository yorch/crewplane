import { join } from "node:path";
import { readPrivateJson } from "../private-json.ts";
import { usableState } from "../run-ownership.ts";
import { acquire } from "./watch.ts";

/** Who holds the supervisor lease of a control directory, and the way on. */
function heldBy(control: string, pid: number): string {
  const state = usableState(control);
  if (!state?.running || state.pid !== pid) {
    const unreadable =
      state === null &&
      readPrivateJson(join(control, "state.json")).kind !== "absent";
    return `A supervisor${unreadable ? "" : " that is still starting"} or another crewplane command (PID ${pid}) is using this project; wait a moment, check with \`crewplane status\`, then retry`;
  }
  return state.draining
    ? `A supervisor is already running (PID ${pid}) and draining: it starts nothing new and stops when its last run ends. Wait until \`crewplane status\` reports it gone, then retry; \`crewplane cancel --all true\` ends its runs now`
    : `A supervisor is already running (PID ${pid}). See \`crewplane status\`; to replace it, run \`crewplane stop\` and retry once it has ended`;
}

/** The lease only one supervisor, or one command in its place, can hold. */
export const acquireSupervisor = (control: string) =>
  acquire(control, (pid) => heldBy(control, pid));
