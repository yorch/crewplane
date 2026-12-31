import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { processIdentity } from "./liveness.ts";
import { withProcessLock } from "./process-lock.ts";

it("recovers only a dead lock owner and serializes a live owner's critical section", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    await writeFile(
      path,
      JSON.stringify({ pid: 2147483647, token: randomUUID() }),
      { mode: 0o600 },
    );
    await withProcessLock(path, async () =>
      expect(JSON.parse(await readFile(path, "utf8")).pid).toBe(process.pid),
    );
    let release = () => {};
    let entered = false;
    let acquired = () => {};
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const first = withProcessLock(path, async () => {
      acquired();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await ready;
    const second = withProcessLock(path, async () => {
      entered = true;
    });
    await setTimeout(40);
    expect(entered).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(entered).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("leaves no temp files and does not mask the result when the owner file becomes unreadable", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    const value = await withProcessLock(path, async () => {
      await rm(path);
      await writeFile(path, "not json", { mode: 0o600 });
      return "done";
    });
    expect(value).toBe("done");
    await rm(path);
    await withProcessLock(path, async () => undefined);
    expect(await readdir(root)).toEqual([]);
    await expect(
      withProcessLock(path, async () => {
        await rm(path);
        await writeFile(path, "not json", { mode: 0o600 });
        throw new Error("operation failed");
      }),
    ).rejects.toThrow("operation failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("sweeps stale temp files orphaned by a crash while recovering a dead owner", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    await writeFile(
      path,
      JSON.stringify({ pid: 2147483647, token: randomUUID() }),
      { mode: 0o600 },
    );
    const stale = `${path}.${randomUUID()}.tmp`;
    const fresh = `${path}.${randomUUID()}.tmp`;
    await writeFile(stale, "{}");
    await writeFile(fresh, "{}");
    const old = new Date(Date.now() - 120_000);
    await utimes(stale, old, old);
    await withProcessLock(path, async () => undefined);
    const names = await readdir(root);
    expect(names).not.toContain(stale.split("/").pop());
    expect(names).toContain(fresh.split("/").pop());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("never takes over a lock that names its own PID", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    await writeFile(
      path,
      JSON.stringify({ pid: process.pid, token: randomUUID() }),
      { mode: 0o600 },
    );
    await expect(withProcessLock(path, async () => "ran")).rejects.toThrow(
      "another container",
    );
    expect(await readdir(root)).toEqual(["lock"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("gives up on a FIFO at the lock path instead of blocking on it", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    execFileSync("mkfifo", ["-m", "600", path]);
    await expect(withProcessLock(path, async () => "ran")).rejects.toThrow(
      "Process lock unavailable",
    );
  } finally {
    // Unblock a reader that did block, so a failure does not hang the run.
    await open(path, constants.O_WRONLY | constants.O_NONBLOCK).then(
      (handle) => handle.close(),
      () => undefined,
    );
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("recovers a lock whose PID now belongs to another process", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    const identity = processIdentity(process.pid) as string;
    await writeFile(
      path,
      JSON.stringify({
        pid: process.pid,
        token: randomUUID(),
        identity: `${identity.split("|")[0]}|1`,
      }),
      { mode: 0o600 },
    );
    await withProcessLock(path, async () =>
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
        pid: process.pid,
        identity,
      }),
    );
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("names the recovery file that a crash left behind", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const path = join(root, "lock");
  try {
    await writeFile(
      path,
      JSON.stringify({ pid: 2147483647, token: randomUUID() }),
      { mode: 0o600 },
    );
    await writeFile(`${path}.recovery`, "", { mode: 0o600 });
    await expect(withProcessLock(path, async () => "ran")).rejects.toThrow(
      `remove ${path}.recovery and retry`,
    );
    expect((await readdir(root)).sort()).toEqual(["lock", "lock.recovery"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("refuses a symlinked ancestor, names it without control characters and writes nothing through it", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "process-lock-"));
  const target = join(root, "target");
  const link = join(root, "planted\u001b[31m\nlink");
  try {
    await mkdir(target);
    await symlink(target, link);
    let ran = false;
    const error = await withProcessLock(
      join(link, "store", "lock"),
      async () => {
        ran = true;
      },
    ).then(
      () => null,
      (reason: Error) => reason,
    );
    expect(ran).toBe(false);
    expect(await readdir(target)).toEqual([]);
    expect(error?.message).toContain(
      `Unsafe lock ancestor: ${join(root, "planted?[31m?link")} is a symbolic link`,
    );
    expect(error?.message).toContain("run the command again");
    expect(error?.message).not.toMatch(/\p{Cc}/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
