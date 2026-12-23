import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { snapshot } from "../../board.ts";
import type { Work } from "../../contracts.ts";
import { sha256Json } from "../../hash.ts";
import { defaultCoordinatorRole } from "../../project.ts";
import { git, gitLocation } from "./git.ts";

type Board = Awaited<ReturnType<typeof snapshot>>;

const maxHashedBytes = 16 * 1024 * 1024;
const maxIndexBytes = 256 * 1024 * 1024;
/** A bounded regular file, or null; never follows a link or blocks on a FIFO. */
async function readRegular(path: string, limit: number) {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = await file.stat();
    if (!st.isFile() || st.size > limit) return null;
    const content = Buffer.alloc(st.size);
    let length = 0;
    while (length < st.size) {
      const { bytesRead } = await file.read(content, length, st.size - length);
      if (!bytesRead) return null;
      length += bytesRead;
    }
    return content;
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}
/**
 * Fingerprint of the checkout. Its git configuration and attributes are agent
 * writable, and any git command that reads file content (`status`, `diff`) runs
 * the filter programs they name. So git only compares the index with file
 * metadata, and changed files are hashed here. Each part fails on its own: an
 * unusable one must not hide a new commit.
 */
async function codeState(
  cwd: string,
  location: NodeJS.ProcessEnv,
  scratch: string,
) {
  // Git also reads (and filters) a file whose times are not older than the
  // index file. A copy dated at the epoch switches that check off, at the
  // price of missing a same-size edit in the very second of a `git add`.
  const index = join(scratch, "index");
  const content = await readRegular(
    join(location.GIT_DIR ?? "", "index"),
    maxIndexBytes,
  );
  if (content) {
    await writeFile(index, content, { mode: 0o600 });
    await utimes(index, 0, 0);
  }
  const env = {
    ...location,
    GIT_INDEX_FILE: index,
  };
  const list = (...args: string[]) => {
    try {
      return git(cwd, args, env).split("\0").filter(Boolean);
    } catch {
      return ["unavailable"];
    }
  };
  const stat = async (path: string) => {
    try {
      const st = await lstat(path);
      return [st.size, st.mtimeMs];
    } catch {
      return ["unavailable"];
    }
  };
  // Alternating ":oldMode newMode oldId newId status" and path entries.
  const raw = list("diff-files", "--raw", "-z", "--ignore-submodules=dirty");
  const changed: unknown[] = raw.length === 1 ? [raw] : [];
  let budget = maxHashedBytes * 4;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [meta = "", name = ""] = [raw[i], raw[i + 1]];
    const [oldMode, newMode, oldId = ""] = meta.slice(1).split(" ");
    const path = join(location.GIT_WORK_TREE ?? cwd, name);
    const bytes = await readRegular(path, Math.min(maxHashedBytes, budget));
    budget -= bytes?.length ?? 0;
    const id =
      bytes &&
      createHash(oldId.length === 64 ? "sha256" : "sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
    // Rewritten with identical content: only the index's file times are stale.
    if (id === oldId && oldMode === newMode) continue;
    changed.push([meta, name, id ?? (await stat(path))]);
  }
  return {
    head: list("rev-parse", "HEAD"),
    staged: list("diff-index", "--cached", "--raw", "-z", "HEAD"),
    changed,
    untracked: await Promise.all(
      list("ls-files", "--others", "--exclude-standard", "-z")
        .slice(0, 1000)
        .map(async (name) => [name, ...(await stat(join(cwd, name)))]),
    ),
  };
}

export async function progress(
  board: Board,
  cwd: string,
  work: Pick<Work, "lane" | "task">,
  coordinator: string = defaultCoordinatorRole,
  location: NodeJS.ProcessEnv | null = gitLocation(cwd),
) {
  let code = "";
  if (location) {
    let scratch: string | undefined;
    try {
      scratch = await mkdtemp(join(tmpdir(), "crewplane-index-"));
      code = sha256Json(await codeState(cwd, location, scratch));
    } catch {
      code = "unavailable"; // No temporary space must never fail the run itself.
    } finally {
      if (scratch)
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }
  return sha256Json({
    tasks: board.tasks
      .filter(
        (t) => t.live && (work.lane === coordinator || t.id === work.task),
      )
      .map((t) =>
        work.lane === coordinator
          ? {
              id: t.id,
              assignment: t.live?.assignment,
              accepted: t.live?.accepted,
            }
          : t.live,
      ),
    messageIds: board.messages
      .filter(
        (m) => m.from === work.lane && (!work.task || m.task === work.task),
      )
      .map((m) => m.id),
    code,
  });
}
