import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type EvidenceCaptureInput,
  type EvidenceRunInput,
  evidenceScenarios,
} from "../engine/evidence/contract.ts";
import {
  createEvidenceStore,
  evidenceMimeValid,
  evidenceRejected,
} from "../engine/evidence/store.ts";
import { printablePath } from "../project.ts";
import { type Invocation, options, output, readInput } from "./shared.ts";

const captureRules: Record<string, [(value: unknown) => boolean, string]> = {
  route: [
    (v) => typeof v === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(v),
    "a lowercase alias of letters, digits and hyphens, starting with a letter, at most 64 characters (not a URL)",
  ],
  scenario: [
    (v) => (evidenceScenarios as readonly unknown[]).includes(v),
    `one of ${evidenceScenarios.join(", ")}`,
  ],
  step: [
    (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 999,
    "a whole number from 0 to 999",
  ],
  browser: [
    (v) => v === "chromium" || v === "chrome",
    "one of chromium, chrome",
  ],
  viewport: [
    (v) => {
      const size = v as Record<string, unknown> | null;
      return (
        typeof size === "object" &&
        size !== null &&
        Object.keys(size).sort().join() === "height,width" &&
        Object.values(size).every(
          (n) =>
            Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 8192,
        )
      );
    },
    '{"width":N,"height":N} with whole numbers from 1 to 8192',
  ],
  mime: [
    (v) =>
      ["image/png", "image/jpeg", "image/webp", "video/webm"].includes(
        v as string,
      ),
    "one of image/png, image/jpeg, image/webp, video/webm",
  ],
  outcome: [
    (v) => ["captured", "finding", "recheck"].includes(v as string),
    "one of captured, finding, recheck",
  ],
  findingIds: [
    (v) =>
      Array.isArray(v) &&
      v.length <= 100 &&
      v.every((id) => /^finding_[a-f0-9]{32}$/.test(id)),
    "an array of at most 100 IDs of the form finding_ and 32 hex digits (may be empty)",
  ],
  recheckOf: [
    (v) => v === null || /^ev_[a-f0-9]{32}$/.test(v as string),
    "null or an artifact ID of the form ev_ and 32 hex digits",
  ],
};

/**
 * Which part of the capture metadata the store would refuse. It names fields
 * and what they take, never what was given: metadata can hold anything.
 */
export function captureProblem(input: unknown): string | null {
  const fields = Object.keys(captureRules);
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return `metadata must be a JSON object with the fields ${fields.join(", ")}`;
  if (Object.keys(input).some((key) => !fields.includes(key)))
    return `metadata has a field that is not accepted; the fields are ${fields.join(", ")}`;
  for (const [field, [valid, expected]] of Object.entries(captureRules))
    if (!valid((input as Record<string, unknown>)[field]))
      return `${field} must be ${expected}`;
  return null;
}

export async function evidenceCommand(invocation: Invocation) {
  const { requested, rest, store: projectStore } = invocation;
  const [action, ...args] = rest;
  const opts = options(args, ["--input", "--file", "--run", "--task"]);
  const applicable: Record<string, string[]> = {
    list: ["--task"],
    create: ["--input"],
    append: ["--run", "--input", "--file"],
    manifest: ["--run"],
  };
  for (const key of Object.keys(opts))
    if (applicable[action ?? ""]?.includes(key) === false)
      throw new Error(`${key} does not apply to evidence ${action}`);
  if (opts["--run"] && !/^qa_[a-f0-9]{32}$/.test(opts["--run"]))
    throw new Error(
      "--run needs a run ID (qa_...) as shown by crewplane evidence list",
    );
  const store = await createEvidenceStore(join(projectStore, "evidence"));
  const metadata = async () => {
    if (!opts["--input"])
      throw new Error("Evidence mutation requires --input metadata.json");
    const text = await readInput(resolve(requested, opts["--input"]));
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Evidence metadata is not valid JSON");
    }
  };
  if (action === "list")
    return output(
      await store.list(opts["--task"] ? { task: opts["--task"] } : {}),
    );
  if (action === "create")
    return output(
      await store.createRun((await metadata()) as EvidenceRunInput),
    );
  if (action === "manifest" && opts["--run"])
    return output(await store.manifest(opts["--run"]));
  if (action === "append" && opts["--run"] && opts["--file"]) {
    const path = resolve(requested, opts["--file"]);
    const stat = await import("node:fs/promises")
      .then((fs) => fs.stat(path))
      .catch((error: NodeJS.ErrnoException) => {
        throw error.code === "ENOENT"
          ? new Error(`file not found: ${printablePath(path)}`)
          : error;
      });
    if (stat.size > 16 * 1024 * 1024)
      throw new Error("Evidence file exceeds artifact limit");
    const capture = (await metadata()) as EvidenceCaptureInput;
    const refused = (why: string) => new Error(`Evidence rejected: ${why}`);
    const problem = captureProblem(capture);
    if (problem) throw refused(problem);
    const bytes = await readFile(path);
    if (!evidenceMimeValid(capture.mime, bytes))
      throw refused(`--file is not ${capture.mime} content, as mime says`);
    try {
      return output(await store.append(opts["--run"], capture, bytes));
    } catch (error) {
      if (!evidenceRejected(error)) throw error;
      throw refused(
        (await store.manifest(opts["--run"]))
          ? "recheckOf must name a stored artifact, and the run and the evidence store must have room left"
          : "no run has this --run ID; see crewplane evidence list",
      );
    }
  }
  throw new Error(
    "Use evidence list|create|append|manifest with the options each takes; run crewplane evidence --help",
  );
}
