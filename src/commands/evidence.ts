import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  EvidenceCaptureInput,
  EvidenceRunInput,
} from "../engine/evidence/contract.ts";
import { createEvidenceStore } from "../engine/evidence/store.ts";
import { printablePath } from "../project.ts";
import { type Invocation, options, output, readInput } from "./shared.ts";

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
    return output(
      await store.append(
        opts["--run"],
        (await metadata()) as EvidenceCaptureInput,
        await readFile(path),
      ),
    );
  }
  throw new Error(
    "Use evidence list|create|append|manifest with the options each takes; run crewplane evidence --help",
  );
}
