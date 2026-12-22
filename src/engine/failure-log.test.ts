import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  credentialValues,
  describeExit,
  ErrorOutput,
  failureLogLimits,
  pruneFailureLogs,
} from "./failure-log.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});
const read = (secrets: string[], ...chunks: string[]) => {
  const output = new ErrorOutput(secrets);
  for (const chunk of chunks) output.add(chunk);
  return output.read();
};

it("finds the credentials among an agent's variables", () => {
  expect(
    credentialValues({
      OPENAI_API_KEY: "sk-synthetic",
      GH_TOKEN: "ghp-synthetic-longer",
      SHORT_KEY: "abc",
      PATH: "/usr/bin:/bin",
      HTTPS_PROXY: "http://user:hunter2@proxy.invalid:8080",
      EMPTY_TOKEN: "",
    }),
  ).toEqual(["ghp-synthetic-longer", "sk-synthetic", "hunter2"]);
});

it("removes a credential even when it arrives in two chunks", () => {
  expect(read(["sk-synthetic"], "key sk-syn", "thetic refused\n").text).toBe(
    "key [credential removed] refused\n",
  );
});

it("keeps only the end, in bounded memory, and never part of a credential", () => {
  const secret = `secret-${"s".repeat(200)}`;
  const max = failureLogLimits.characters;
  // Every offset at which the cut can fall within the credential.
  for (let shift = 0; shift < 2 * secret.length; shift += 7) {
    const { text, omitted } = read(
      [secret],
      "a".repeat(2 * max + shift),
      ...Array.from({ length: 700 }, () => `${secret}${"b".repeat(180)}`),
      "the end\n",
    );
    expect(omitted).toBe(true);
    expect(text.length).toBeLessThanOrEqual(max);
    expect(text.endsWith("the end\n")).toBe(true);
    expect(text).not.toContain("sss");
  }
});

it("says when nothing was left out, and drops terminal control", () => {
  expect(read([], "\u001b[31mred\u001b[0m\r\nbell\u0007\ttab\n")).toEqual({
    text: "red\nbell\ttab\n",
    omitted: false,
  });
  expect(read([], " \n\n").text).toBe("");
  expect(read([]).text).toBe("");
});

it("describes how a run ended", () => {
  const exit = { code: null, signal: null, launchError: null };
  expect(describeExit({ ...exit, code: 3 })).toBe("exit code 3");
  expect(describeExit({ ...exit, signal: "SIGKILL" })).toBe("signal SIGKILL");
  expect(describeExit({ ...exit, code: 1, launchError: "ENOENT" })).toBe(
    "could not start: ENOENT",
  );
});

it("deletes logs by age and count, and nothing else", async () => {
  const control = mkdtempSync(join(tmpdir(), "crewplane-failure-log-"));
  scratch.push(control);
  await pruneFailureLogs(control);
  const directory = join(control, "failure-logs");
  mkdirSync(directory);
  const now = Date.now();
  const add = (name: string, ageMs: number) => {
    writeFileSync(join(directory, name), "x");
    const at = new Date(now - ageMs);
    utimesSync(join(directory, name), at, at);
  };
  add("expired.log", failureLogLimits.ageMs + 60000);
  add("notes.txt", failureLogLimits.ageMs + 60000);
  for (let i = 0; i < failureLogLimits.files + 5; i++)
    add(`run-${i}.log`, i * 1000);
  await pruneFailureLogs(control, now);
  expect(existsSync(join(directory, "notes.txt"))).toBe(true);
  const logs = readdirSync(directory).filter((name) => name.endsWith(".log"));
  expect(logs).toHaveLength(failureLogLimits.files);
  expect(logs).toContain("run-0.log");
  expect(logs).not.toContain("expired.log");
  expect(logs).not.toContain(`run-${failureLogLimits.files}.log`);
});
