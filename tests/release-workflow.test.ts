import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";

// Text-level reading of release.yml (no YAML dependency): jobs sit at two
// spaces, their steps start with "      - ".
const workflow = readFileSync(
  new URL("../.github/workflows/release.yml", import.meta.url),
  "utf8",
);

function steps(job: string): string[] {
  const body = workflow.split(new RegExp(`^  ${job}:$`, "m"))[1];
  assert.ok(body, `job ${job} not found`);
  const own = body.split(/^ {2}\S/m)[0] ?? "";
  return own.split(/^ {6}- /m).slice(1);
}

test("jobs that produce or sign release bytes restore no cached Bun", () => {
  for (const job of ["build", "publish"]) {
    const setup = steps(job).filter((s) => s.includes("oven-sh/setup-bun@"));
    assert.equal(setup.length, 1, job);
    assert.match(setup[0] ?? "", /^ {10}no-cache: true$/m, job);
  }
});

test("publish downloads only the two build artifacts, by exact name", () => {
  const downloads = steps("publish").filter((s) =>
    s.includes("actions/download-artifact@"),
  );
  assert.deepEqual(
    downloads.map((s) => [
      /^ {10}name: (.+)$/m.exec(s)?.[1],
      /^ {10}path: (.+)$/m.exec(s)?.[1],
    ]),
    [
      ["release-linux", "incoming/linux"],
      ["release-macos", "incoming/macos"],
    ],
  );
  for (const s of downloads) assert.doesNotMatch(s, /pattern:|merge-multiple:/);
});

test("the signing step receives the current and previous keys", () => {
  const sign = steps("publish").find((s) => s.includes("sign-release.ts"));
  assert.ok(sign);
  for (const name of ["RELEASE_SIGNING_KEY", "RELEASE_SIGNING_KEY_PREVIOUS"])
    assert.ok(
      sign.includes(`\n          ${name}: \${{ secrets.${name} }}\n`),
      name,
    );
});

const linux = "crewplane-v1.2.3-linux-x86_64";
const macos = "crewplane-v1.2.3-macos-arm64";
const good = [
  `linux/${linux}`,
  `linux/${linux}.sha256`,
  `macos/${macos}`,
  `macos/${macos}.sha256`,
];

// Runs the workflow's own shell from the step that gathers the assets.
function gather(files: string[], links: string[] = []) {
  const step = steps("publish").find((s) =>
    s.startsWith("name: Check the downloaded file set"),
  );
  assert.ok(step, "file set check step not found");
  const script = (step.split(/^ {8}run: \|\n/m)[1] ?? "").replace(
    /^ {10}/gm,
    "",
  );
  const dir = mkdtempSync(join(tmpdir(), "release-set-"));
  try {
    for (const file of files) {
      mkdirSync(dirname(join(dir, "incoming", file)), { recursive: true });
      writeFileSync(join(dir, "incoming", file), "x");
    }
    for (const link of links) symlinkSync("/dev/null", join(dir, link));
    const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
      cwd: dir,
      env: { ...process.env, TAG: "v1.2.3" },
      encoding: "utf8",
    });
    const released =
      run.status === 0 ? readdirSync(join(dir, "release")).sort() : [];
    return { status: run.status, released };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("publish accepts exactly the assets expected for the tag", () => {
  const result = gather(good);
  assert.equal(result.status, 0);
  assert.deepEqual(result.released, good.map((f) => f.split("/")[1]).sort());
});

test("publish refuses extra, missing, misplaced and non-regular files", () => {
  const bad: Record<string, ReturnType<typeof gather>> = {
    extra: gather([...good, "linux/crewplane-v1.2.3-linux-arm64"]),
    nested: gather([...good, "macos/sub/file"]),
    missing: gather(good.slice(1)),
    otherTag: gather(good.map((f) => f.replace("1.2.3", "1.2.4"))),
    swapped: gather(good.map((f) => f.replace(/^linux\//, "macos/"))),
    link: gather(good.slice(1), [`incoming/linux/${linux}`]),
  };
  for (const [name, result] of Object.entries(bad))
    assert.notEqual(result.status, 0, name);
});
