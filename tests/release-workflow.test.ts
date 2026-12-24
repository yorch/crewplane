import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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

test("a release starts as a draft, with its tag, and is published last", () => {
  const config = JSON.parse(
    readFileSync(
      new URL("../release-please-config.json", import.meta.url),
      "utf8",
    ),
  );
  // Without the tag, the jobs have nothing to check out and the next release
  // PR cannot find where its changelog starts.
  assert.equal(config.packages["."].draft, true);
  assert.equal(config.packages["."]["force-tag-creation"], true);

  const names = steps("publish").map((s) => /^name: (.+)$/m.exec(s)?.[1]);
  assert.deepEqual(names.slice(-2), [
    "Attach binaries to the release",
    "Publish the release",
  ]);
  // No other step makes a release public, and none runs after a failure.
  assert.equal(workflow.match(/draft=false/g)?.length, 1);
  assert.doesNotMatch(workflow, /always\(\)|failure\(\)|continue-on-error/);
});

// Runs the workflow's own shell against a stand-in for gh.
function publish(local: string[], attached: string[]) {
  const step = steps("publish").find((s) =>
    s.startsWith("name: Publish the release"),
  );
  assert.ok(step, "publish step not found");
  const script = (step.split(/^ {8}run: \|\n/m)[1] ?? "").replace(
    /^ {10}/gm,
    "",
  );
  const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
  try {
    mkdirSync(join(dir, "release"));
    mkdirSync(join(dir, "bin"));
    for (const file of local) writeFileSync(join(dir, "release", file), "x");
    writeFileSync(
      join(dir, "attached"),
      attached.map((f) => `${f}\n`).join(""),
    );
    writeFileSync(
      join(dir, "bin/gh"),
      `#!/bin/sh
case "$*" in
  "release view v1.2.3 --repo o/r --json assets "*) cat attached ;;
  "release view v1.2.3 --repo o/r --json databaseId "*) echo 42 ;;
  "api "*) echo "$*" > published ;;
  *) echo "unexpected: gh $*" >&2; exit 9 ;;
esac
`,
      { mode: 0o755 },
    );
    const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        TAG: "v1.2.3",
        GITHUB_REPOSITORY: "o/r",
      },
      encoding: "utf8",
    });
    const call = join(dir, "published");
    return {
      status: run.status,
      call: existsSync(call) ? readFileSync(call, "utf8").trim() : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("publishing needs every file attached and leaves 'latest' to the version", () => {
  const files = good.map((f) => f.split("/")[1] ?? "");
  assert.deepEqual(publish(files, [...files].reverse()), {
    status: 0,
    call: "api --method PATCH repos/o/r/releases/42 -F draft=false -f make_latest=legacy --jq .html_url",
  });
  for (const [name, local, attached] of [
    ["none attached", files, []],
    ["one missing", files, files.slice(1)],
    ["one extra", files, [...files, "other"]],
    ["nothing built", [], []],
  ] as const) {
    const result = publish([...local], [...attached]);
    assert.notEqual(result.status, 0, name);
    assert.equal(result.call, null, name);
  }
});
