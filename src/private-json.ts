import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";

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
/** One wording for a control file that cannot be used, naming it. */
export const invalidPrivateState = (path: string) =>
  `Invalid private state: ${path.replace(/\p{Cc}/gu, "?")} cannot be read as valid JSON. Inspect it before recovery${path.endsWith("/state.json") || path.endsWith("/desired.json") ? "; `crewplane recover` explains how to go on without it" : ""}`;
