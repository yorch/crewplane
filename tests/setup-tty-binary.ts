import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Drives the COMPILED `dist/crewplane setup` wizard inside a real pseudo-terminal
 * (Bun.spawn with `terminal`): colour with digit-key menus, NO_COLOR with
 * arrow-key menus, and CREWPLANE_SETUP_PLAIN=1 with typed menus. Each run
 * checks that the wizard cancels cleanly with nothing installed. The fake
 * harness executables are never run: setup only checks them.
 */

const bin = resolve("dist/crewplane");
const temp = realpathSync(mkdtempSync(join(tmpdir(), "crewplane-tty-")));
const tools = join(temp, "tools");
const TIMEOUT_MS = 10000;
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const SGR = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");
// CSI, OSC and two-character escape sequences: everything that is not text.
const ANSI = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
  "g",
);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const stripAll = (text: string) => text.replace(ANSI, "").replace(/\r/g, "");

if (!existsSync(bin)) throw Error(`missing ${bin}; run bun run build first`);
mkdirSync(tools, { recursive: true });
chmodSync(tools, 0o700);
for (const name of ["claude", "pi"]) {
  const path = join(tools, name);
  writeFileSync(path, "#!/bin/sh\nexit 9\n");
  chmodSync(path, 0o700);
}

/** A fresh repository, home and state directory per run: nothing shared, nothing real. */
function makeRun(label: string) {
  const base = join(temp, label);
  const root = join(base, "project");
  const home = join(base, "home");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(state, { recursive: true });
  const env: Record<string, string> = {
    PATH: `${tools}:/usr/bin:/bin`,
    HOME: home,
    XDG_STATE_HOME: state,
    CREWPLANE_STATE_DIR: state,
    CREWPLANE_NO_AUTO_UPDATE: "1",
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
  };
  git(root, "init", "-q", "--initial-branch=main");
  git(root, "config", "user.name", "Synthetic");
  git(root, "config", "user.email", "fixture@example.invalid");
  const init = spawnSync(bin, ["--project", root, "init"], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(init.status, 0, `init: ${init.stderr}`);
  writeFileSync(
    join(root, "crewplane.json"),
    JSON.stringify({
      version: 1,
      coordinator: "captain",
      reviewers: ["inspector"],
      tasksPath: "tickets",
      planPath: "ROADMAP.md",
      statusPath: "PROGRESS.md",
      instructionsPath: "GUIDELINES.md",
    }),
  );
  mkdirSync(join(root, "tickets"));
  writeFileSync(join(root, "GUIDELINES.md"), "Synthetic project.\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "test: initialize synthetic project");
  return { root, state, env };
}

/** Anything that is an installed configuration under the run's state directory. */
function installedConfigs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: false })
    .map(String)
    .filter((entry) => entry.endsWith("config.json"));
}

interface Transcript {
  raw: string;
  plain: string;
  code: number;
}

/**
 * Expect-style driver over Bun's PTY. Every wait consumes the text it matched,
 * so a later wait cannot be satisfied by an earlier prompt.
 */
async function runWizard(
  label: string,
  env: Record<string, string>,
  root: string,
  menus: "digits" | "arrows" | "typed",
): Promise<Transcript> {
  let raw = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn([bin, "--project", root, "setup"], {
    cwd: root,
    env,
    terminal: {
      cols: 100,
      rows: 40,
      data(_term, chunk) {
        raw += decoder.decode(chunk, { stream: true });
      },
    },
  });
  const terminal = proc.terminal;
  assert(terminal, "Bun.spawn did not attach a terminal");
  let consumed = 0;
  const plainNow = () => stripAll(raw);
  const fail = (message: string) => {
    proc.kill();
    const tail = plainNow().slice(-2000);
    throw Error(
      `[${label}] ${message}\n--- last 2000 chars of output ---\n${tail}\n--- end ---`,
    );
  };
  const waitFor = async (
    pattern: string | RegExp,
    what: string,
  ): Promise<void> => {
    const deadline = Date.now() + TIMEOUT_MS;
    while (true) {
      const plain = plainNow();
      if (typeof pattern === "string") {
        const at = plain.indexOf(pattern, consumed);
        if (at >= 0) {
          consumed = at + pattern.length;
          return;
        }
      } else {
        const global = new RegExp(pattern.source, "g");
        global.lastIndex = consumed;
        const match = global.exec(plain);
        if (match) {
          consumed = match.index + match[0].length;
          return;
        }
      }
      if (Date.now() > deadline) fail(`timed out waiting for ${what}`);
      await Bun.sleep(20);
    }
  };
  /** Wait for a prompt, then type the answer and Enter ("" accepts the default). */
  const answer = async (
    pattern: string | RegExp,
    what: string,
    text: string,
  ) => {
    await waitFor(pattern, what);
    terminal.write(`${text}\r`);
  };
  try {
    // Template: menu, then the mixed-template reviewer menu.
    // Menus: arrow-key selection on a TTY, typed choices with
    // CREWPLANE_SETUP_PLAIN=1. Option 4 is mixed, reviewer option 2 is pi;
    // 0 accepts the default.
    const menu = async (question: string, what: string, pick: number) => {
      await waitFor(question, what);
      const typed = pick ? String(pick) : "";
      if (menus === "typed")
        return answer("Choice (number or name)", what, typed);
      // Every menu marks its default; once it is drawn, keys may arrive.
      await waitFor("(default)", what);
      if (menus === "digits" || pick === 0) terminal.write(`${typed}\r`);
      // Home, then Down (pick - 1) times.
      else terminal.write(`${ESC}[H${`${ESC}[B`.repeat(pick - 1)}\r`);
    };
    const settled = (line: string) =>
      menus === "typed" ? Promise.resolve() : waitFor(line, `settled ${line}`);
    await menu("Template:", "template menu", 4);
    await settled("Template: mixed");
    await menu("Reviewer harness:", "reviewer harness menu", 2);
    await settled("Reviewer harness: pi");
    // Executables (claude then pi; Enter keeps the detected path).
    await answer(
      "Absolute path to the claude executable",
      "claude executable",
      "",
    );
    await answer("Absolute path to the pi executable", "pi executable", "");
    // Models.
    await answer("Claude model (", "Claude model", "claude-opus-5-5");
    await answer("Pi model as PROVIDER/MODEL (blank", "Pi model", "");
    // Claude lane settings: permission mode menu, then MCP, settings sources, cost.
    await menu("Permission mode for implementer", "permission mode menu", 0);
    await answer("MCP servers: strict or inherit", "MCP servers", "");
    await answer("Settings sources (comma list", "settings sources", "");
    await answer("Max spend per Claude run", "max spend", "");
    // Lanes and tasks.
    await answer("Implementer lane IDs", "implementer lanes", "");
    await answer("Allowed task IDs (comma list", "allowed task IDs", "t1,t2");
    // Limits, in source order.
    for (const name of [
      "maxParallel",
      "intervalSeconds",
      "maxRunMinutes",
      "maxRunsPerHour",
    ])
      await answer(`${name} (`, `limit ${name}`, "");
    // Confirmation: not stopped, then refuse the review.
    await answer("Is the supervisor stopped", "stopped confirmation", "no");
    await answer("Looks right?", "review confirmation", "no");
    const code = await Promise.race([
      proc.exited,
      Bun.sleep(TIMEOUT_MS).then(() =>
        fail("wizard did not exit after cancelling"),
      ),
    ]);
    return { raw, plain: plainNow(), code: code ?? -1 };
  } finally {
    proc.kill();
    terminal.close();
  }
}

const run = (label: string, extra: Record<string, string>) => {
  const { root, state, env } = makeRun(label);
  return { root, state, env: { ...env, ...extra } };
};

try {
  // (a) default colour.
  const colour = run("colour", {});
  const coloured = await runWizard("colour", colour.env, colour.root, "digits");
  assert.equal(coloured.code, 1, `colour run exit code\n${coloured.plain}`);
  assert.match(coloured.plain, /Setup cancelled/);
  assert.match(
    coloured.raw,
    new RegExp(`${ESC}\\[[0-9;]*m`),
    "default run emitted no SGR colour",
  );
  assert.ok(
    coloured.plain.includes("Crewplane guided setup"),
    "header missing (colour)",
  );
  assert.ok(coloured.plain.includes("[1/6]"), "step counter missing (colour)");
  assert.deepEqual(
    installedConfigs(colour.state),
    [],
    "colour run installed a config",
  );

  if (process.env.CREWPLANE_TTY_TRANSCRIPT)
    writeFileSync(process.env.CREWPLANE_TTY_TRANSCRIPT, coloured.plain);

  // (b) NO_COLOR: no colour SGR, same text.
  const plain = run("no-color", { NO_COLOR: "1" });
  const mono = await runWizard("no-color", plain.env, plain.root, "arrows");
  assert.equal(mono.code, 1, `NO_COLOR run exit code\n${mono.plain}`);
  assert.match(mono.plain, /Setup cancelled/);
  const sgrParams = [...mono.raw.matchAll(SGR)].map((m) => m[1] ?? "");
  const coloursLeft = sgrParams.filter((params) =>
    params.split(";").some((p) => p !== "" && p !== "0"),
  );
  assert.deepEqual(
    coloursLeft,
    [],
    "NO_COLOR run emitted colour SGR sequences",
  );
  assert.ok(
    mono.plain.includes("Crewplane guided setup"),
    "header missing (NO_COLOR)",
  );
  assert.ok(mono.plain.includes("[1/6]"), "step counter missing (NO_COLOR)");
  assert.deepEqual(
    installedConfigs(plain.state),
    [],
    "NO_COLOR run installed a config",
  );

  // (c) CREWPLANE_SETUP_PLAIN=1 keeps the typed menus on a real terminal.
  const typed = run("plain-menus", { CREWPLANE_SETUP_PLAIN: "1" });
  const typedRun = await runWizard(
    "plain-menus",
    typed.env,
    typed.root,
    "typed",
  );
  assert.equal(typedRun.code, 1, `typed-menu run exit code\n${typedRun.plain}`);
  assert.match(typedRun.plain, /Setup cancelled/);
  assert.deepEqual(
    installedConfigs(typed.state),
    [],
    "typed run installed a config",
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log(
  "setup wizard in a pseudo-terminal: digit, arrow-key and typed menus, colour and NO_COLOR runs cancelled cleanly",
);
