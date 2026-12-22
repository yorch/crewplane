import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitEnvironment, supervisorGitEnvironment } from "./environment.ts";

it("never fetches a missing object through a program the repository names", async () => {
  const root = await mkdtemp(join(tmpdir(), "crewplane-lazy-fetch-"));
  try {
    const marker = join(root, "ran");
    const program = join(root, "program.sh");
    await writeFile(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, {
      mode: 0o755,
    });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env: gitEnvironment() });
    git("init", "-q");
    for (const [key, value] of [
      ["user.name", "Synthetic"],
      ["user.email", "synthetic@example.invalid"],
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `ext::${program}`],
      ["protocol.ext.allow", "always"],
    ] as const)
      git("config", key, value);
    git("commit", "-q", "--allow-empty", "-m", "init");
    const lookUp = (env: NodeJS.ProcessEnv) =>
      spawnSync(
        "git",
        ["merge-base", "--is-ancestor", "1".repeat(40), "HEAD"],
        { cwd: root, env },
      ).status;

    expect(lookUp(supervisorGitEnvironment())).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    // The trap is real: git without these settings does run the program.
    lookUp(gitEnvironment());
    expect(existsSync(marker)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
