import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { publishJson } from "../../io.ts";

const intentPath = (directory: string) => join(directory, "desired.json");
const record = (
  directory: string,
  desiredRunning: boolean,
  reason: string,
  at: string,
) =>
  publishJson(intentPath(directory), {
    version: 1,
    desiredRunning,
    reason,
    at,
  });

/** Keeps the supervisor stopped until a person starts it again. */
export const recordStop = (directory: string, at: string) =>
  record(directory, false, "intentional-stop", at);
export const recordStart = (
  directory: string,
  reason: "start" | "authorized-rollout",
  at: string,
) => record(directory, true, reason, at);

/** Whether a stop is on record; one that cannot be read is an error. */
export async function stopRecorded(directory: string) {
  let text: string;
  try {
    text = await readFile(intentPath(directory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const desired = JSON.parse(text) as { desiredRunning?: boolean };
  return desired.desiredRunning === false;
}
