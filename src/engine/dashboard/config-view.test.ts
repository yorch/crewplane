import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { controlDirectory } from "../../control.ts";
import { defaultPolicy } from "../../project.ts";
import { configView } from "./config-view.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "crewplane-config-view-"));
});
afterEach(async () => {
  await rm(controlDirectory(root), { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});
const view = () =>
  configView(root, {
    store: join(root, ".crewplane-state"),
    policy: defaultPolicy,
  });
const install = async (text: string) => {
  const directory = controlDirectory(root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "config.json"), text, { mode: 0o600 });
};

it("reports a project that was never configured", async () => {
  expect(await view()).toMatchObject({
    version: 1,
    installed: false,
    state: "not-configured",
    digest: null,
    roles: null,
    lanes: [],
    ok: false,
    problems: [{ code: "CONFIG_MISSING", lane: null }],
    credentials: "not-probed",
    binariesExecuted: false,
  });
});

it("treats JSON that is not an object as not installed", async () => {
  await install("[1]");
  expect(await view()).toMatchObject({
    installed: false,
    roles: null,
    lanes: [],
    ok: false,
  });
});

it("names a lane without echoing values it was not asked for", async () => {
  await install(
    JSON.stringify({
      lanes: {
        builder: {
          enabled: true,
          harness: "not-a-harness",
          apiKey: "SYNTHETIC-SECRET",
        },
      },
    }),
  );
  const result = await view();
  expect(result.state).toBe("invalid");
  expect(result.lanes).toEqual([
    {
      id: "builder",
      enabled: true,
      valid: false,
      role: "implementer",
      reviewerRole: null,
    },
  ]);
  expect(JSON.stringify(result)).not.toContain("SYNTHETIC-SECRET");
});

it("gives the warnings of crewplane doctor", async () => {
  await install(
    JSON.stringify({
      version: 1,
      root,
      binary: "/bin/sh",
      allowedTasks: ["T-MISSING"],
      maxParallel: 1,
      intervalSeconds: 60,
      maxRunMinutes: 10,
      maxRunsPerHour: 10,
      confirmedStoppedAt: "2026-01-01T00:00:00.000Z",
      lanes: { builder: { enabled: true, harness: "codex" } },
    }),
  );
  const { warnings } = await view();
  expect(warnings.map((w) => w.code)).toEqual(
    expect.arrayContaining(["TASK_CARDS_MISSING", "POLICY_MISSING"]),
  );
  expect(
    warnings.find((w) => w.code === "TASK_CARDS_MISSING")?.message,
  ).toContain("T-MISSING");
});
