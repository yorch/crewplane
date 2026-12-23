import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ControlLogEntry } from "../../contracts.ts";
import {
  type Control,
  closedDecision,
  control,
  recordOutcome,
} from "../control-policy.ts";
import {
  type DecisionRecord,
  keptText,
  readDecision,
} from "../decision-history.ts";
import { isAdvisoryRun } from "../harness.ts";
import type { Supervisor } from "./context.ts";
import { recordStart, recordStop, stopRecorded } from "./intent.ts";
import { save } from "./state.ts";
import { type Asked, perform, type Result } from "./verbs.ts";

const queuedFiles = async (commandsDir: string) =>
  (await readdir(commandsDir)).filter((f) => /^[a-f0-9-]{36}\.json$/.test(f));
const readCommand = (commandsDir: string, file: string) =>
  readFile(join(commandsDir, file), "utf8")
    .then((text) => control(JSON.parse(text)))
    .catch(() => ({ action: "invalid" }) as Control);

/** What the decision history keeps of an applied answer. */
function decisionRecord(
  id: string,
  c: Control,
  code: string,
  at: string,
  asked: Asked | null,
): DecisionRecord {
  return {
    version: 1,
    id,
    at,
    issuer: c.issuer ?? null,
    lane: c.lane ?? "",
    task: c.task ?? null,
    runId: asked?.runId ?? null,
    pauseId: c.pauseId ?? null,
    resolution: c.resolution === "approve" ? "approve" : "deny",
    code,
    ...(asked && isAdvisoryRun(asked) ? { advisory: true as const } : {}),
    question: asked ? keptText(asked.summary ?? "") : null,
    note: keptText(c.text ?? ""),
  };
}

/**
 * Keeps the decision whose outcome a crash separated from its record. Its
 * command file is the proof: it goes only after the record, and `at` ties it to
 * the logged command. The pause's summary is still the question unless it has
 * run since; with several pauses for one task it is not known which it was.
 */
async function keepLateDecision(ctx: Supervisor, file: string) {
  const id = file.replace(/\.json$/, "");
  const entry = ctx.state.controlLog?.find((e) => e.id === id);
  if (entry?.action !== "resolve" || entry.outcome !== "applied") return;
  const c = await readCommand(ctx.commandsDir, file);
  if (c.action !== "resolve" || c.at !== entry.at) return;
  if ((await readDecision(ctx.directory, id)).status !== "absent") return;
  const records = Object.values(ctx.state.records).filter(
    (r) => r.lane === c.lane && r.task === (c.task ?? null),
  );
  const [only] = records.length === 1 ? records : [];
  const unchanged = Date.parse(only?.startedAt ?? "") <= Date.parse(entry.at);
  await ctx.decisions.keep(
    decisionRecord(
      id,
      c,
      entry.code,
      entry.at,
      only && unchanged ? only : null,
    ),
  );
}

/**
 * Removes command files whose id is already recorded: a writer that raced the
 * unlink (an exclusive create after consumption) must not leave a file that is
 * never read again. Also covers a crash between recording the id and removing
 * the file. Only while every recorded id is persisted, so not after a fault.
 */
async function dropConsumed(ctx: Supervisor) {
  const consumed = new Set(ctx.state.commands);
  for (const file of await queuedFiles(ctx.commandsDir))
    if (consumed.has(file)) {
      await keepLateDecision(ctx, file);
      await unlink(join(ctx.commandsDir, file)).catch(() => {});
    }
}

/** Commands not consumed yet, oldest first. */
export async function readCommands({ commandsDir, state }: Supervisor) {
  const consumed = new Set(state.commands);
  const pending = await Promise.all(
    (await queuedFiles(commandsDir))
      .filter((f) => !consumed.has(f))
      .map(async (file) => ({
        file,
        value: await readCommand(commandsDir, file),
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
  asked?: Asked,
) {
  recordOutcome(ctx.state, file, c, outcome, code, at);
  await save(ctx);
  // The outcome is persisted; copy it to the histories (best effort, never
  // throws) and only then consume the command.
  if (asked)
    await ctx.decisions.keep(
      decisionRecord(file.replace(/\.json$/, ""), c, code, at, asked),
    );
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
  await dropConsumed(ctx);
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
    const { outcome, code, asked } = result;
    await settleCommand(ctx, file, c, outcome, code, at, asked);
    if (outcome === "applied") ctx.rescan = true;
  }
}
