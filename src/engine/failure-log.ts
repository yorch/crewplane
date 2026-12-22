import { chmod, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { durableMkdir } from "../io.ts";

/**
 * The end of what a failed run wrote to its error output, one private file per
 * run in the control directory. It is raw harness output and may hold secrets,
 * so it is written only when a run fails, never enters the project store, the
 * state, traces or the dashboard (they carry at most its name), is bounded, and
 * is deleted by age and count while a supervisor runs.
 */
export const failureLogLimits = {
  characters: 64 * 1024,
  files: 50,
  ageMs: 7 * 24 * 3600000,
};
const folder = "failure-logs";
export const failureLogsDirectory = (control: string) => join(control, folder);
const logName = /^[A-Za-z0-9_-]{1,128}\.log$/;

/** Variables whose values are credentials, by the usual naming. */
const credentialName =
  /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|_PAT$|_DSN$/i;
/** Shorter values are no secrets worth the false matches. */
const minimumSecret = 8;
/** The credentials an agent was given, longest first so none is left in part. */
export function credentialValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (credentialName.test(name) && value.length >= minimumSecret)
      values.add(value);
    // A proxy address may carry a password.
    const password = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s:]*:([^/@\s]+)@/i.exec(
      value,
    )?.[1];
    if (password) values.add(password);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Keeps only the end of a stream, in bounded memory. */
export class ErrorOutput {
  private text = "";
  private total = 0;
  private readonly secrets: string[];
  private readonly longest: number;
  constructor(secrets: string[] = []) {
    this.secrets = secrets;
    this.longest = secrets[0]?.length ?? 0;
  }
  add(chunk: string) {
    this.total += chunk.length;
    this.text += chunk;
    const keep = failureLogLimits.characters + 2 * this.longest;
    // Cut in steps: a slice per chunk would be slow for a chatty harness.
    if (this.text.length > 2 * keep) this.text = this.text.slice(-keep);
  }
  /** What may be written: credentials and terminal control removed. */
  read(): { text: string; omitted: boolean } {
    let { text } = this;
    const cut = this.total > text.length;
    for (const secret of this.secrets)
      text = text.replaceAll(secret, "[credential removed]");
    // The cut may have left the end of a credential at the very start.
    if (cut) text = text.slice(this.longest);
    const omitted = cut || text.length > failureLogLimits.characters;
    text = text
      .slice(-failureLogLimits.characters)
      .replace(/\r\n/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: removed so that reading the log cannot drive a terminal
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/[^\P{Cc}\n\t]/gu, "");
    return { text: text.trim() ? text : "", omitted };
  }
}

/** How a run ended, in words that fit in a sentence. */
export function describeExit(exit: {
  code: number | null;
  signal: string | null;
  launchError: string | null;
}): string {
  if (exit.launchError) return `could not start: ${exit.launchError}`;
  if (exit.signal) return `signal ${exit.signal}`;
  return exit.code === null ? "exit unknown" : `exit code ${exit.code}`;
}

/** Writes one log; returns its name relative to the control directory. */
export async function writeFailureLog(
  control: string,
  run: {
    runId: string;
    lane: string;
    task: string | null;
    harness: string;
    exit: string;
    at: string;
  },
  output: { text: string; omitted: boolean },
): Promise<string> {
  const name = `${run.runId}.log`;
  if (!logName.test(name)) throw new Error("Invalid run id");
  const directory = failureLogsDirectory(control);
  await durableMkdir(directory, { root: control });
  await chmod(directory, 0o700);
  const header = [
    `Crewplane failure log. May contain secrets: do not share it unread.`,
    `agent ${run.lane}, task ${run.task ?? "none"}, ${run.harness}, ${run.exit}, ${run.at}`,
    output.omitted
      ? "Only the end of the error output was kept."
      : "Complete error output.",
    "---",
  ];
  await writeFile(
    join(directory, name),
    `${header.join("\n")}\n${output.text}${output.text.endsWith("\n") ? "" : "\n"}`,
    { flag: "wx", mode: 0o600 },
  );
  return `${folder}/${name}`;
}

/** Deletes logs past the age or count limit. Never throws: it is upkeep. */
export async function pruneFailureLogs(control: string, now = Date.now()) {
  try {
    const directory = failureLogsDirectory(control);
    const logs: { path: string; at: number }[] = [];
    for (const name of await readdir(directory)) {
      if (!logName.test(name)) continue;
      const path = join(directory, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) logs.push({ path, at: info.mtimeMs });
    }
    logs.sort((a, b) => b.at - a.at);
    for (const [index, log] of logs.entries())
      if (
        index >= failureLogLimits.files ||
        now - log.at > failureLogLimits.ageMs
      )
        await unlink(log.path).catch(() => {});
  } catch {
    // Nothing kept yet, or unreadable: the next pass tries again.
  }
}
