import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { controlDirectory, ensureControlDirectory } from "../../control.ts";
import { controlLogView, parseControlLogQuery } from "./control-log.ts";
import { readRuntime } from "./runtime-files.ts";

const previous = process.env.CREWPLANE_STATE_DIR;
let base = "";
let root = "";
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-runtime-files-")));
  root = join(base, "project");
  mkdirSync(root);
  process.env.CREWPLANE_STATE_DIR = join(base, "state");
});
afterAll(() => {
  if (previous === undefined) delete process.env.CREWPLANE_STATE_DIR;
  else process.env.CREWPLANE_STATE_DIR = previous;
  rmSync(base, { recursive: true, force: true });
});

it("reports a file that was never written as missing and a broken one as unreadable", async () => {
  // No control directory at all: nothing has been installed or run.
  expect(await readRuntime(root)).toEqual({
    state: null,
    config: null,
    missing: { state: true, config: true },
  });
  const dir = controlDirectory(root);
  await ensureControlDirectory(dir);
  const state = join(dir, "state.json");
  writeFileSync(join(dir, "config.json"), "{}", { mode: 0o600 });
  for (const broken of ["{", "null", "[]"]) {
    writeFileSync(state, broken, { mode: 0o600 });
    expect((await readRuntime(root)).missing).toEqual({
      state: false,
      config: false,
    });
  }
  rmSync(state);
  symlinkSync(join(base, "nowhere"), state);
  expect((await readRuntime(root)).missing.state).toBe(false);
});

it("passes the difference on in the control log", async () => {
  const query = parseControlLogQuery(new URLSearchParams());
  if (!query) throw new Error("query");
  expect(await controlLogView(null, query, undefined, true)).toMatchObject({
    available: false,
    missing: true,
  });
  expect(await controlLogView(null, query)).toMatchObject({
    available: false,
    missing: false,
  });
});
