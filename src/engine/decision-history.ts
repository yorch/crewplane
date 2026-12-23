import { chmod, lstat, opendir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { checkControlDirectory } from "../control.ts";
import { durableMkdir, publishJson, readPrivateFile } from "../io.ts";

/**
 * Decision history: what an agent asked, what the operator answered and the
 * note that went with it, one private file per applied `resolve` command, named
 * by the command id, in `decisions/` in the control directory.
 *
 * It holds agent and operator text, so it is never copied into the state, the
 * control log, traces, the project store, an agent's prompt or a log line; only
 * the dashboard reads it, one record at a time. The supervisor writes a record
 * strictly AFTER the outcome is persisted and BEFORE the command file is
 * consumed: a crash can leave a record missing, never one of a decision that
 * did not happen, and the next start writes the missing one from the command
 * file (see `commands.ts`). A failure is counted and surfaced, never thrown.
 */
export const decisionLimits = {
  records: 500,
  /** UTF-8 bytes of the question and of the note, each. */
  textBytes: 16 * 1024,
};
const folder = "decisions";
export const decisionsDirectory = (control: string) => join(control, folder);
/** Two texts of only escaped characters double in JSON; the rest is ids. */
const fileBytes = 96 * 1024;
/** Directory entries looked at per pass, so that a flooded folder cannot stall one. */
const scanLimit = 5000;
const recordName = /^[a-f0-9-]{36}\.json$/;
const temporaryName = /^[a-f0-9-]{36}\.json\.[a-f0-9-]{36}\.tmp$/;

// Control and format characters (bidi overrides, zero-width and tag characters
// included) could make the text read differently from what it says. Tab and
// newline stay, and so do the joiners some scripts need.
const hidden = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/** Text as it can be shown, without what could disguise it. */
export const plainText = (value: string) => value.replace(hidden, "").trim();

export interface KeptText {
  text: string;
  /** The text was longer than the limit; the rest was not kept. */
  cut: boolean;
}
export function keptText(value: string): KeptText {
  // The encoding also replaces unpaired surrogates.
  const bytes = Buffer.from(plainText(value), "utf8");
  let end = Math.min(bytes.length, decisionLimits.textBytes);
  while (end < bytes.length && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), cut: end < bytes.length };
}

export interface DecisionRecord {
  version: 1;
  /** The command's id, also its id in the control log. */
  id: string;
  /** The command's time, as in the control log. */
  at: string;
  issuer: string | null;
  lane: string;
  task: string | null;
  runId: string | null;
  pauseId: string | null;
  resolution: "approve" | "deny";
  /** The outcome code of the control log. */
  code: string;
  /** The answer was about the findings of a no-tools review. */
  advisory?: true;
  /** Empty text: the agent gave none. Null: it is not known what it asked. */
  question: KeptText | null;
  note: KeptText;
}

export interface DecisionStats {
  failures: number;
  lastFailureAt: string;
  lastCode: string;
}
export interface DecisionWriter {
  /** Removes leftovers of a crash and records past the limit; never throws. */
  start(): Promise<void>;
  /** Keeps one record unless it is there already; never throws. */
  keep(record: DecisionRecord): Promise<void>;
  /** Failures since this supervisor started, or null when there were none. */
  stats(): DecisionStats | null;
  /** Waits, at most `ms`, for an abandoned write, so it cannot outlive the lease. */
  settled(ms?: number): Promise<void>;
}

const fault = (code: string) => Object.assign(new Error(code), { code });
const ignoreMissing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
};
const oursAlone = (info: { uid: number; mode: number }) => {
  const uid = process.getuid?.();
  return (uid === undefined || info.uid === uid) && (info.mode & 0o077) === 0;
};

/** Names in the folder, at most `scanLimit`; none when it does not exist. */
async function names(directory: string) {
  const found: string[] = [];
  try {
    for await (const entry of await opendir(directory)) {
      found.push(entry.name);
      if (found.length >= scanLimit) break;
    }
  } catch (error) {
    ignoreMissing(error as NodeJS.ErrnoException);
  }
  return found;
}

/** Deletes the oldest records past the limit, never the one just written. */
async function prune(directory: string, limit: number, written?: string) {
  const records = (await names(directory)).filter((n) => recordName.test(n));
  if (records.length <= limit) return;
  const aged: { path: string; at: number }[] = [];
  for (const name of records) {
    const path = join(directory, name);
    const info = await lstat(path).catch(() => null);
    if (info && !info.isDirectory())
      aged.push({ path, at: name === written ? Infinity : info.mtimeMs });
  }
  aged.sort((a, b) => b.at - a.at);
  for (const { path } of aged.slice(limit))
    await unlink(path).catch(ignoreMissing);
}

export function createDecisionWriter(
  control: string,
  options: {
    publish?: typeof publishJson;
    records?: number;
    /** How long the supervisor waits for one write (default 2 s). */
    timeoutMs?: number;
    warn?: (message: string) => void;
  } = {},
): DecisionWriter {
  const directory = decisionsDirectory(control);
  const publish = options.publish ?? publishJson;
  const limit = options.records ?? decisionLimits.records;
  const warn = options.warn ?? ((message) => console.error(message));
  let stats: DecisionStats | null = null;
  let busy: Promise<void> | null = null;

  const fail = (error: unknown) => {
    const code = String((error as NodeJS.ErrnoException)?.code ?? "")
      .replace(/[^A-Z0-9_]/g, "")
      .slice(0, 24);
    const failures = (stats?.failures ?? 0) + 1;
    stats = {
      failures,
      lastFailureAt: new Date().toISOString(),
      lastCode: code || "ERROR",
    };
    if (failures === 1 || failures % 100 === 0)
      warn(
        `crewplane: the decision history in ${directory} could not be updated (${stats.lastCode}); ${failures} failure${failures === 1 ? "" : "s"} since start. Decisions themselves are unaffected.`,
      );
  };
  /** One job at a time, and never longer than the timeout for the caller. */
  const guarded = async (job: () => Promise<void>) => {
    // Only after an abandoned write that still hangs.
    if (busy) return fail(fault("BUSY"));
    let abandoned = false;
    const current = job()
      .catch((error) => {
        if (!abandoned) fail(error);
      })
      .finally(() => {
        busy = null;
      });
    busy = current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        abandoned = true;
        fail(fault("TIMEOUT"));
        resolve();
      }, options.timeoutMs ?? 2000);
    });
    await Promise.race([current, waited]);
    clearTimeout(timer);
  };
  /** Never through a symlink or into a folder of somebody else. */
  const ownFolder = async () => {
    await durableMkdir(directory, { root: control });
    const info = await lstat(directory);
    if (!info.isDirectory()) throw fault("UNSAFE");
    if (!oursAlone(info)) await chmod(directory, 0o700);
  };

  return {
    start: () =>
      guarded(async () => {
        const info = await lstat(directory).catch(ignoreMissing);
        if (!info) return;
        if (!info.isDirectory()) throw fault("UNSAFE");
        for (const name of await names(directory))
          if (temporaryName.test(name))
            await unlink(join(directory, name)).catch(ignoreMissing);
        await prune(directory, limit);
      }),
    keep: (record) =>
      guarded(async () => {
        const name = `${record.id}.json`;
        if (!recordName.test(name)) throw fault("INVALID");
        await ownFolder();
        await publish(join(directory, name), record, { exclusive: true }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          },
        );
        await prune(directory, limit, name);
      }),
    stats: () => stats,
    settled: async (ms = 3000) => {
      if (!busy) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        busy,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}

export type DecisionRead =
  | { status: "recorded"; record: DecisionRecord }
  /** Aged out, never written, or answered under a release that kept none. */
  | { status: "absent" }
  /** Something is there, but not a private record this release understands. */
  | { status: "unreadable" };

const isText = (value: unknown): value is KeptText => {
  const kept = value as KeptText | null;
  return (
    typeof kept === "object" &&
    typeof kept?.text === "string" &&
    typeof kept.cut === "boolean"
  );
};
const isRecord = (value: unknown, id: string): value is DecisionRecord => {
  const r = value as DecisionRecord | null;
  const optional = (field: unknown) =>
    field === null || typeof field === "string";
  return (
    typeof r === "object" &&
    r?.version === 1 &&
    r.id === id &&
    [r.at, r.lane, r.code].every((field) => typeof field === "string") &&
    [r.issuer, r.task, r.runId, r.pauseId].every(optional) &&
    ["approve", "deny"].includes(r.resolution) &&
    (r.question === null || isText(r.question)) &&
    isText(r.note)
  );
};

/** One bounded read of one record, for the dashboard. Never throws. */
export async function readDecision(
  control: string,
  id: string,
): Promise<DecisionRead> {
  const directory = decisionsDirectory(control);
  try {
    if (!recordName.test(`${id}.json`)) return { status: "absent" };
    if (!checkControlDirectory(control)) return { status: "absent" };
    const info = await lstat(directory);
    if (!info.isDirectory() || !oursAlone(info))
      return { status: "unreadable" };
    const value: unknown = JSON.parse(
      await readPrivateFile(join(directory, `${id}.json`), fileBytes),
    );
    return isRecord(value, id)
      ? { status: "recorded", record: value }
      : { status: "unreadable" };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "absent" }
      : { status: "unreadable" };
  }
}
