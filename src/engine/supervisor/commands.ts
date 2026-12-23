import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ControlLogEntry } from "../../contracts.ts";
import {
  type Control,
  closedDecision,
  control,
  recordOutcome,
} from "../control-policy.ts";
import type { Supervisor } from "./context.ts";
import { recordStart, recordStop, stopRecorded } from "./intent.ts";
import { save } from "./state.ts";
import { perform, type Result } from "./verbs.ts";

/** Commands not consumed yet, oldest first. */
export async function readCommands({ commandsDir, state }: Supervisor) {
  const queuedFiles = (await readdir(commandsDir)).filter((f) =>
    /^[a-f0-9-]{36}\.json$/.test(f),
  );
  // A command file whose id is already recorded was consumed: a writer
  // that raced the unlink (an exclusive create after consumption) must
  // not leave a file that is never read again. Also covers a crash
  // between recording the id and removing the file.
  const consumed = new Set(state.commands);
  for (const f of queuedFiles)
    if (consumed.has(f)) await unlink(join(commandsDir, f)).catch(() => {});
  const pending = await Promise.all(
    queuedFiles
      .filter((f) => !consumed.has(f))
      .map(async (file) => ({
        file,
        value: await readFile(join(commandsDir, file), "utf8")
          .then((text) => control(JSON.parse(text)))
          .catch(() => ({ action: "invalid" }) as Control),
      })),
  );
  return pending.sort(
    (a, b) =>
      (a.value.at ?? "").localeCompare(b.value.at ?? "") ||
      a.file.localeCompare(b.file),
  );
}

/** Issued for another supervisor; a pause only ever narrows, so it stays valid. */
export function isStale(ctx: Supervisor, c: Control) {
  if (c.action === "pause") return false;
  const currentGeneration = c.generation
    ? c.generation === ctx.state.generation
    : c.at
      ? c.at >= ctx.startedAt
      : c.v === 1 && ["nudge", "stop", "rollout"].includes(c.action);
  const previousGenCommand =
    !!c.generation &&
    c.generation === ctx.previousGeneration &&
    !!c.at &&
    c.at >= ctx.startedAt;
  return !(currentGeneration || previousGenCommand);
}

/** Persists the command's one outcome and only then consumes its file. */
export async function settleCommand(
  ctx: Supervisor,
  file: string,
  c: Control,
  outcome: ControlLogEntry["outcome"],
  code: string,
  at: string,
) {
  recordOutcome(ctx.state, file, c, outcome, code, at);
  await save(ctx);
  // The outcome is persisted; copy it to the history file (best effort,
  // never throws) and only then consume the command.
  await ctx.history.sync(ctx.state.controlLog ?? []);
  await unlink(join(ctx.commandsDir, file)).catch(() => {});
}

/** What a command writes before it changes the state; false when it may not. */
async function writeIntent({ directory }: Supervisor, c: Control, at: string) {
  if (c.action === "stop") await recordStop(directory, at);
  else if (c.action === "rollout") {
    if (await stopRecorded(directory)) return false;
    await recordStart(directory, "authorized-rollout", at);
  }
  return true;
}

/** Carries out every waiting command, one after another. */
export async function serveCommands(ctx: Supervisor) {
  for (const { file, value: c } of await readCommands(ctx)) {
    const at = c.at ?? new Date().toISOString();
    // Whether anybody still waits for the answer. An unreadable board must not
    // stop a command: then the note is queued, and dropped later if need be.
    const board =
      c.action === "resolve"
        ? await ctx.readBoard(ctx.config.root).catch(() => undefined)
        : undefined;
    let result: Result = { outcome: "stale", code: "STALE_GENERATION" };
    if (!isStale(ctx, c)) {
      const allowed = await writeIntent(ctx, c, at);
      // Nothing is awaited between the effect and the save in settleCommand:
      // no other save may persist an effect without its outcome.
      result = perform(ctx, c, at, allowed, board);
    }
    if (result.code === "DECISION_CLOSED")
      console.error(`crewplane: ${closedDecision}`);
    const { outcome, code } = result;
    await settleCommand(ctx, file, c, outcome, code, at);
    if (outcome === "applied") ctx.rescan = true;
  }
}
