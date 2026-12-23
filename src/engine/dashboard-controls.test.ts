import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { controlDirectory } from "../control.ts";
import { createDashboard } from "./dashboard.ts";

const root = mkdtempSync(join(tmpdir(), "crewplane-controls-"));
const token = "11111111-1111-4111-8111-111111111111";
let server: ReturnType<typeof createDashboard>;
let url = "";
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
const post = (body: unknown, headers: Record<string, string>) =>
  fetch(`${url}/api/control`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
beforeAll(async () => {
  writeFileSync(join(root, ".gitignore"), ".crewplane-state/\n");
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  git("add", ".");
  git("commit", "-qm", "test: controls fixture");
  server = createDashboard(root, { controls: { token } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  url = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});
const origin = () => ({ origin: url, "x-crewplane-token": token });
it("requires exact Origin, token and JSON for hold/cancel only", async () => {
  expect(
    (
      await post(
        { action: "pause", lane: "builder" },
        {
          "x-crewplane-token": token,
        },
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await post(
        { action: "pause", lane: "builder" },
        {
          origin: "http://foreign.invalid",
          "x-crewplane-token": token,
        },
      )
    ).status,
  ).toBe(403);
  expect(
    (await post({ action: "pause", lane: "builder" }, { origin: url })).status,
  ).toBe(403);
  expect(
    (
      await post(
        { action: "pause", lane: "builder" },
        {
          ...origin(),
          "x-crewplane-token": "wrong",
        },
      )
    ).status,
  ).toBe(403);
  expect(
    (await post({ action: "retry", lane: "builder" }, { ...origin() })).status,
  ).toBe(400);
  expect(
    (await post({ action: "pause", lane: "builder" }, { ...origin() })).status,
  ).toBe(200);
  expect(
    (
      await post(
        {
          action: "cancel",
          lane: "builder",
          run: "1794100000001-00000000-0000-4000-8000-000000000001",
        },
        { ...origin() },
      )
    ).status,
  ).toBe(200);
  const directory = join(controlDirectory(realpathSync(root)), "commands");
  const files = readdirSync(directory).filter((file) => file.endsWith(".json"));
  const commands = files.map(
    (file) =>
      JSON.parse(readFileSync(join(directory, file), "utf8")) as {
        action: string;
      },
  );
  expect(commands.map((command) => command.action).sort()).toEqual([
    "cancel",
    "pause",
  ]);
  // Commands are authority: nothing may land in the agent-writable store.
  expect(existsSync(join(root, ".crewplane-state/supervisor"))).toBe(false);
  expect(directory.startsWith(root)).toBe(false);
  expect(statSync(directory).mode & 0o077).toBe(0);
});
it("answers 503 instead of hanging when a control cannot be queued", async () => {
  const directory = join(controlDirectory(realpathSync(root)), "commands");
  const moved = `${directory}.moved`;
  renameSync(directory, moved);
  writeFileSync(directory, "not a directory");
  try {
    const response = await post(
      { action: "pause", lane: "builder" },
      { ...origin() },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error:
        "Control could not be queued. Retry; if it fails again, run the same crewplane command in a terminal to see why.",
      code: "QUEUE_FAILED",
    });
  } finally {
    rmSync(directory, { force: true });
    renameSync(moved, directory);
  }
});
// Root writes everywhere.
it.skipIf(process.getuid?.() === 0)(
  "says why nothing was queued when storage refuses it, without a path",
  async () => {
    const directory = join(controlDirectory(realpathSync(root)), "commands");
    chmodSync(directory, 0o500);
    try {
      const response = await post(
        { action: "pause", lane: "builder" },
        { ...origin() },
      );
      expect(response.status).toBe(503);
      const { error } = (await response.json()) as { error: string };
      expect(error).toContain("NOT queued");
      expect(error).toContain("permission denied (EACCES)");
      expect(error).not.toContain(directory);
    } finally {
      chmodSync(directory, 0o700);
    }
  },
);
it("names an unsafe control directory without giving its path", async () => {
  const directory = controlDirectory(realpathSync(root));
  chmodSync(directory, 0o777);
  try {
    const response = await post(
      { action: "pause", lane: "builder" },
      { ...origin() },
    );
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe("QUEUE_FAILED");
    expect(body.error).toContain("control directory is not safe to use");
    expect(body.error).not.toContain(directory);
  } finally {
    chmodSync(directory, 0o700);
  }
});
