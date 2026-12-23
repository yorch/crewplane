import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";

/** Rename a file that cannot be used, so that nothing is lost; the new path. */
export async function setAside(path: string): Promise<string> {
  let to = `${path}.unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  if (existsSync(to)) to = `${to}-${randomUUID()}`;
  await rename(path, to);
  return to;
}

const maxBytes = 64 * 1024 * 1024;
export type PrivateJson =
  | { kind: "value"; value: unknown }
  | { kind: "absent" }
  | { kind: "invalid" };
/** Bounded, non-blocking read: a FIFO, symlink or huge file is "invalid". */
export function readPrivateJson(path: string): PrivateJson {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        constants.O_NOCTTY,
    );
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) return { kind: "invalid" };
    return { kind: "value", value: JSON.parse(readFileSync(fd, "utf8")) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "invalid" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/** How to go on without an installed configuration that cannot be read. */
export const replaceConfig =
  "Stop the supervisor, then install a new configuration: run `crewplane setup` and choose to install, or in scripts `crewplane setup --non-interactive true --template NAME --tasks ID,ID --confirm-stopped true --install true`, or `crewplane configure --file PATH` with your own file. The damaged file is set aside, not deleted";
/** One wording for a control file that cannot be used, naming it. */
export const invalidPrivateState = (path: string) =>
  `Invalid private state: ${path.replace(/\p{Cc}/gu, "?")} cannot be read as valid JSON. ${
    path.endsWith("/config.json")
      ? replaceConfig
      : `Inspect it before recovery${path.endsWith("/state.json") || path.endsWith("/desired.json") ? "; `crewplane recover` explains how to go on without it" : ""}`
  }`;
