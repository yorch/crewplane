import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { invalidPrivateState, readPrivateJson } from "./private-json.ts";

const dir = mkdtempSync(join(tmpdir(), "crewplane-private-json-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("tells a value, an absent file and an unusable one apart", () => {
  const path = join(dir, "value.json");
  writeFileSync(path, '{"a":[1]}');
  expect(readPrivateJson(path)).toEqual({ kind: "value", value: { a: [1] } });
  writeFileSync(path, "null");
  expect(readPrivateJson(path)).toEqual({ kind: "value", value: null });
  expect(readPrivateJson(join(dir, "missing"))).toEqual({ kind: "absent" });
  for (const text of ["", '{"a":'] as const) {
    writeFileSync(path, text);
    expect(readPrivateJson(path)).toEqual({ kind: "invalid" });
  }
  expect(readPrivateJson(dir)).toEqual({ kind: "invalid" });
});

it("does not follow a symlink, even a dangling one", () => {
  const target = join(dir, "target.json");
  writeFileSync(target, "1");
  symlinkSync(target, join(dir, "link"));
  symlinkSync(join(dir, "nowhere"), join(dir, "dangling"));
  expect(readPrivateJson(join(dir, "link"))).toEqual({ kind: "invalid" });
  expect(readPrivateJson(join(dir, "dangling"))).toEqual({ kind: "invalid" });
});

it("refuses a file over 64 MiB without reading it", () => {
  const path = join(dir, "big.json");
  writeFileSync(path, "1");
  truncateSync(path, 64 * 1024 * 1024 + 1);
  expect(readPrivateJson(path)).toEqual({ kind: "invalid" });
});

it("does not block on a FIFO", () => {
  const path = join(dir, "fifo");
  execFileSync("mkfifo", [path]);
  // In a child: a blocked synchronous open could not be timed out from here.
  const url = new URL("./private-json.ts", import.meta.url).href;
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { readPrivateJson } = await import(${JSON.stringify(url)});
       console.log(readPrivateJson(process.argv[1]).kind);`,
      path,
    ],
    { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
  );
  expect(out.trim()).toBe("invalid");
}, 15_000);

it("names the file, and recovery only where it applies", () => {
  expect(invalidPrivateState("/c/state.json")).toContain("crewplane recover");
  const other = invalidPrivateState("/c/a\u009b.json");
  expect(other).toContain("/c/a?.json");
  expect(other).not.toContain("crewplane recover");
});
