import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Synthetic message boards for the dashboard tests. Messages are written
 * straight into the store, independently of the code under test, with bounded
 * concurrency (a loaded machine must not pay for 30,000 files one at a time),
 * and removed asynchronously and recursively.
 */
export const BOARD_START = Date.parse("2026-01-01T00:00:00Z");

/** A temporary git repository (what the dashboard needs as a project root). */
export function makeProject(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n");
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".");
  git("commit", "-qm", "test: fixture");
  return root;
}

export type Fixture = Record<string, unknown> & { id: string };

/** Writes every record as `<dir>/<id>.json`, `concurrency` files at a time. */
export async function writeMessageFiles(
  dir: string,
  records: Iterable<Fixture>,
  concurrency = 64,
): Promise<number> {
  const iterator = records[Symbol.iterator]();
  let written = 0;
  const worker = async () => {
    for (let next = iterator.next(); !next.done; next = iterator.next()) {
      const record = next.value;
      await writeFile(
        join(dir, `${record.id}.json`),
        JSON.stringify({ schemaVersion: 1, ...record }),
      );
      written += 1;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return written;
}

/** ISO time `seconds` after the start of every synthetic board. */
export const atSecond = (seconds: number) =>
  new Date(BOARD_START + seconds * 1000).toISOString();

export const removeTree = (path: string) =>
  rm(path, { recursive: true, force: true, maxRetries: 3 });
