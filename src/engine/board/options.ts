/** The command table and its options. */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ensure, errorCode, errorMessage, oneOf } from "./values.ts";

/** Every command and the options it takes; anything else is refused. */
const commandOptions = {
  init: [],
  assign: ["agent", "task", "owner", "ref", "text", "file"],
  scope: ["agent", "task", "paths-json"],
  schedule: ["agent", "task", "priority", "dependencies-json", "enqueued-at"],
  claim: ["agent", "task"],
  // state and commit are refused with their own explanation.
  checkpoint: ["agent", "task", "text", "file", "state", "commit"],
  status: ["agent", "task", "state", "commit", "text", "file"],
  send: ["agent", "to", "kind", "task", "reply-to", "commit", "text", "file"],
  inbox: ["agent", "task", "unanswered", "limit", "since"],
  board: [],
  brief: [],
  accept: [
    "agent",
    "task",
    "commit",
    "text",
    "file",
    "strategy",
    "integration-base",
  ],
  release: ["agent", "task", "text", "file"],
} as const satisfies Record<string, readonly string[]>;
export type Command = keyof typeof commandOptions;
type OptionName = (typeof commandOptions)[Command][number];
export type Options = { [name in OptionName]?: string };
export const readOnly = ["init", "inbox", "board", "brief"] as const;
export const isCommand = (value: string): value is Command =>
  Object.hasOwn(commandOptions, value);
export function options(command: Command, args: string[]) {
  const result: Options = {};
  const known: readonly OptionName[] = commandOptions[command];
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i] ?? "";
    const value = args[i + 1] ?? "";
    ensure(
      name.startsWith("--") && value && !value.startsWith("--"),
      "Options require --name value pairs",
    );
    const key = name.slice(2);
    ensure(!Object.hasOwn(result, key), `Duplicate option: ${key}`);
    ensure(
      oneOf(known, key),
      `Unknown ${command} option: --${key}; use ${known.map((option) => `--${option}`).join(", ") || "none"}`,
    );
    result[key] = value;
  }
  return result;
}
export function jsonOption(
  o: Options,
  name: OptionName,
  example: string,
): unknown {
  try {
    return JSON.parse(o[name] ?? "");
  } catch {
    throw new Error(`--${name} requires a JSON array, e.g. '${example}'`);
  }
}
export async function text(options: Options, cwd: string) {
  ensure(
    Boolean(options.text) !== Boolean(options.file),
    "Provide exactly one of --text or --file",
  );
  const value = options.file
    ? await readFile(resolve(cwd, options.file), "utf8").catch(
        (error: unknown) => {
          throw new Error(
            `Cannot read --file ${JSON.stringify(options.file)} (${errorCode(error) ?? errorMessage(error)}); a relative path starts in the directory you run the command from`,
          );
        },
      )
    : (options.text ?? "");
  ensure(
    value.trim().length > 0 && value.length <= 32768,
    "Text must contain 1–32768 characters",
  );
  return value;
}
