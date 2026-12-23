import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { dependencies, reach, tokenize } from "./support/import-graph.ts";

const src = resolve(fileURLToPath(new URL("../src", import.meta.url)));
const board = join(src, "board.ts");
const specifier = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g;

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? files(path)
      : /\.(ts|mjs)$/.test(name) && !/\.test\.ts$/.test(name)
        ? [path]
        : [];
  });

/** Relative imports of a module; the composition root board.ts is a deliberate seam, not a dependency. */
const imports = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(specifier)]
    .map((match) => resolve(dirname(file), match[1] ?? ""))
    .filter((path) => existsSync(path) && statSync(path).isFile())
    .filter((path) => path !== board);

function reachable(start: string) {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...imports(file));
  }
  return seen;
}

it("keeps profile parsers out of core: engine, project and ports never reach src/profiles", () => {
  const profiles = join(src, "profiles");
  const core = [
    ...files(join(src, "engine")),
    join(src, "project.ts"),
    join(src, "ports.ts"),
  ];
  expect(core.length).toBeGreaterThan(20);
  const leaks = core.flatMap((file) =>
    [...reachable(file)]
      .filter((path) => path.startsWith(`${profiles}/`))
      .map((path) => `${relative(src, file)} -> ${relative(src, path)}`),
  );
  expect(leaks).toEqual([]);
  // The composition root is where profiles are wired.
  expect([...reachable(board)].some((p) => p.startsWith(profiles))).toBe(true);
});

/**
 * Core policy (supervisor, orchestration, agents CLI, watch/monitor, status,
 * migrate, the CLI's non-dashboard commands) must read the raw whole board.
 * Bounding, projection, text cuts and control-character stripping belong to
 * the dashboard's HTTP layer. This is TRANSITIVE: nothing reachable from the
 * core entry points, through any static, dynamic, `require` or re-export
 * path, may be the dashboard layer, except the two read-only modules core
 * already uses for the supervisor's own process observations.
 */
const CORE_ROOTS = [
  "engine/supervisor.ts",
  "engine/orchestration.ts",
  "engine/watch.ts",
  "engine/read-model.ts",
  "engine/agents.ts",
  "migrate.ts",
  "board.ts",
  // The CLI's commands and what they load: every local import of cli.ts and
  // src/commands except the one dashboard command (checked below, so a new
  // import must be listed).
  "commands/board.ts",
  "commands/configure.ts",
  "commands/control.ts",
  "commands/doctor.ts",
  "commands/evidence.ts",
  "commands/init.ts",
  "commands/migrate.ts",
  "commands/pin.ts",
  "commands/recover.ts",
  "commands/shared.ts",
  "commands/start.ts",
  "commands/status.ts",
  "commands/update.ts",
  "contracts.ts",
  "control.ts",
  "doctor-config.ts",
  "doctor-warnings.ts",
  "doctor.ts",
  "engine/control-policy.ts",
  "engine/control-queue.ts",
  "engine/end-runs.ts",
  "engine/failure-log.ts",
  "engine/scheduling.ts",
  "engine/evidence/contract.ts",
  "engine/evidence/store.ts",
  "engine/watchdog/runner.ts",
  "environment.ts",
  "help.ts",
  "io.ts",
  "liveness.ts",
  "private-json.ts",
  "project.ts",
  "recover.ts",
  "run-ownership.ts",
  "setup/command.ts",
  "setup/epochs.ts",
  "setup/install.ts",
  "setup/style.ts",
  "update.ts",
];
/** What core legitimately reaches inside the dashboard layer today. */
const ALLOWED_DASHBOARD = [
  "engine/dashboard/headless.ts",
  "engine/dashboard/sanitize.ts",
];
/** Never reachable from core. */
const FORBIDDEN = [
  "engine/dashboard.ts",
  "engine/dashboard/message-window.ts",
  "engine/dashboard/message-store.ts",
  "engine/dashboard/snapshot-view.ts",
  "engine/dashboard/graph-builder.ts",
];

/** What the layering rule finds under `root` (a copy of src in the mutation tests). */
function layering(root: string) {
  const at = (path: string) => join(root, path);
  const { files, findings, chain } = reach(CORE_ROOTS.map(at));
  const inDashboard = (file: string) => {
    const rel = relative(root, file);
    return rel === "engine/dashboard.ts" || rel.startsWith("engine/dashboard/");
  };
  const problems = findings.map(
    (f) => `${relative(root, f.file)}: ${f.problem}`,
  );
  for (const file of files) {
    const rel = relative(root, file);
    if (FORBIDDEN.includes(rel))
      problems.push(`forbidden module reached: ${chain(file, root)}`);
    else if (inDashboard(file) && !ALLOWED_DASHBOARD.includes(rel))
      problems.push(`dashboard layer reached: ${chain(file, root)}`);
  }
  return { problems, reached: [...files].map((f) => relative(root, f)) };
}

it("keeps the dashboard's message window out of core: nothing core reaches, transitively, is the dashboard layer", () => {
  const { problems, reached } = layering(src);
  expect(problems).toEqual([]);
  // The allow-list is what core really reaches, not a guess.
  for (const allowed of ALLOWED_DASHBOARD) expect(reached).toContain(allowed);
  expect(reached.length).toBeGreaterThan(40);
  // Every entry point exists.
  for (const root of CORE_ROOTS) expect(existsSync(join(src, root))).toBe(true);
});

it("lists every command module the CLI loads, so a new import cannot slip past", () => {
  const modules = [join(src, "cli.ts"), ...files(join(src, "commands"))];
  const local = modules.flatMap((file) =>
    dependencies(readFileSync(file, "utf8"))
      .specifiers.filter((s) => s.startsWith("."))
      .map((s) => relative(src, resolve(dirname(file), s)))
      .filter((s) => /\.(ts|mjs)$/.test(s)),
  );
  const dashboard = ["commands/dashboard.ts", "engine/dashboard.ts"];
  const expected = [...new Set(CORE_ROOTS)];
  expect(
    local.filter((s) => !dashboard.includes(s) && !expected.includes(s)),
  ).toEqual([]);
  expect(local).toEqual(expect.arrayContaining(dashboard));
});

it("board.ts is the composition root and imports only the read model from the engine", () => {
  const { specifiers } = dependencies(readFileSync(board, "utf8"));
  const engine = specifiers
    .filter((s) => s.startsWith("./engine/"))
    .map((s) => s.replace(/^\.\//, ""));
  expect(engine).toEqual(["engine/read-model.ts"]);
  // It reaches the dashboard layer only through the read model, within the allow-list.
  const { files } = reach([board]);
  for (const file of files) {
    const rel = relative(src, file);
    if (rel.startsWith("engine/dashboard"))
      expect(ALLOWED_DASHBOARD).toContain(rel);
  }
});

it("nothing outside the dashboard layer names the projection either", () => {
  const dashboardLayer = (file: string) =>
    file === join(src, "engine/dashboard.ts") ||
    file.startsWith(`${join(src, "engine/dashboard")}/`);
  const all = [...new Set([...files(src), ...files(join(src, "engine"))])];
  expect(all.length).toBeGreaterThan(40);
  const named = all
    .filter((file) => !dashboardLayer(file))
    .filter((file) =>
      /\b(projectMessage|boundMessages|wholeBoard)\b/.test(
        readFileSync(file, "utf8"),
      ),
    )
    .map((file) => relative(src, file));
  expect(named).toEqual([]);
});

// The rule is only worth having if it fails when broken. Each case below
// breaks it in a scratch COPY of the code (never the working tree) the way a
// reviewer did, and the same check must find it.
function inCopy(mutate: (root: string) => void) {
  const scratch = mkdtempSync(join(tmpdir(), "crewplane-layering-"));
  try {
    const root = join(scratch, "src");
    cpSync(src, root, {
      recursive: true,
      filter: (path) => !/\.test\.ts$/.test(path) && !/\/assets\//.test(path),
    });
    // Files outside src that modules import (package metadata, release keys).
    for (const name of ["package.json", "release-keys.json"])
      if (existsSync(join(src, "..", name)))
        cpSync(join(src, "..", name), join(scratch, name));
    mutate(root);
    return layering(root).problems;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const prepend = (root: string, file: string, line: string) => {
  const path = join(root, file);
  writeFileSync(path, `${line}\n${readFileSync(path, "utf8")}`);
};
const bypasses: [string, (root: string) => void, RegExp][] = [
  [
    "a direct import of dashboard.ts",
    (r) =>
      prepend(
        r,
        "engine/supervisor.ts",
        'import { dashboardView } from "./dashboard.ts";\nvoid dashboardView;',
      ),
    /forbidden module reached: engine\/supervisor\.ts -> engine\/dashboard\.ts/,
  ],
  [
    "a re-export shim inside engine/dashboard/",
    (r) => {
      writeFileSync(
        join(r, "engine/dashboard/shim.ts"),
        'export * from "./message-window.ts";\n',
      );
      prepend(
        r,
        "engine/orchestration.ts",
        'import { boundMessages } from "./dashboard/shim.ts";\nvoid boundMessages;',
      );
    },
    /forbidden module reached: engine\/orchestration\.ts -> engine\/dashboard\/shim\.ts -> engine\/dashboard\/message-window\.ts/,
  ],
  [
    "an extensionless import",
    (r) =>
      prepend(
        r,
        "engine/watch.ts",
        'import { boundMessages } from "./dashboard/message-window";\nvoid boundMessages;',
      ),
    /forbidden module reached: engine\/watch\.ts -> engine\/dashboard\/message-window\.ts/,
  ],
  [
    "a .js specifier for a .ts file",
    (r) =>
      prepend(
        r,
        "engine/read-model.ts",
        'import { boundMessages } from "./dashboard/message-window.js";\nvoid boundMessages;',
      ),
    /forbidden module reached: engine\/read-model\.ts -> engine\/dashboard\/message-window\.ts/,
  ],
  [
    "a template-literal dynamic import",
    (r) =>
      prepend(
        r,
        "migrate.ts",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text of the mutation.
        'const name = "message-window";\nawait import(`./engine/dashboard/${name}.ts`);',
      ),
    /migrate\.ts: import\(\) with a computed or template argument/,
  ],
  [
    "a computed dynamic import",
    (r) =>
      prepend(
        r,
        "board.ts",
        'const target = ["./engine/dashboard", "snapshot-view.ts"].join("/");\nawait import(target);',
      ),
    /board\.ts: import\(\) with a computed or template argument/,
  ],
  [
    "a require call",
    (r) =>
      prepend(
        r,
        "engine/agents.ts",
        'const loaded = require("../engine/dashboard/message-store");\nvoid loaded;',
      ),
    /forbidden module reached: engine\/agents\.ts -> engine\/dashboard\/message-store\.ts/,
  ],
  [
    "a computed require",
    (r) =>
      prepend(
        r,
        "engine/supervisor.ts",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text of the mutation.
        "const path = `./dashboard/${'graph-builder'}`;\nrequire(path);",
      ),
    /supervisor\.ts: require\(\) with a computed or template argument/,
  ],
  [
    "a type-only import",
    (r) =>
      prepend(
        r,
        "engine/supervisor.ts",
        'import type { DashboardSnapshot } from "./dashboard/snapshot-view.ts";\nexport type Leak = DashboardSnapshot;',
      ),
    /forbidden module reached: engine\/supervisor\.ts -> engine\/dashboard\/snapshot-view\.ts/,
  ],
  [
    "a re-export of the graph builder",
    (r) =>
      prepend(
        r,
        "engine/watch.ts",
        'export * from "./dashboard/graph-builder.ts";',
      ),
    /forbidden module reached: engine\/watch\.ts -> engine\/dashboard\/graph-builder\.ts/,
  ],
  [
    "an import of another dashboard-layer module",
    (r) =>
      prepend(
        r,
        "engine/supervisor.ts",
        'import { controlsView } from "./dashboard/controls.ts";\nvoid controlsView;',
      ),
    /dashboard layer reached: engine\/supervisor\.ts -> engine\/dashboard\/controls\.ts/,
  ],
  [
    "a relative import that names no file",
    (r) =>
      prepend(
        r,
        "engine/supervisor.ts",
        'import "./dashboard/no-such-module.ts";',
      ),
    /relative import "\.\/dashboard\/no-such-module\.ts" names no file/,
  ],
];
for (const [name, mutate, expected] of bypasses)
  it(`the layering check fails on ${name} in a copy`, () => {
    const problems = inCopy(mutate);
    expect(problems.join("\n")).toMatch(expected);
  });

it("the copy used by the mutation tests is clean before it is broken", () => {
  expect(inCopy(() => undefined)).toEqual([]);
});

it("reads the text, not its look: comments, strings and regular expressions are not imports", () => {
  const { specifiers, unreadable } = dependencies(`
    // import { x } from "./dashboard/message-window.ts";
    /* export * from "./dashboard/graph-builder.ts"; */
    const a = "import b from './dashboard/snapshot-view.ts'";
    const re = /import\\s+from\\s+["']\\.\\/x["']/;
    const t = \`require("./dashboard/message-store")\`;
    import real from "./kept.ts";
  `);
  expect(specifiers).toEqual(["./kept.ts"]);
  expect(unreadable).toEqual([]);
  expect(tokenize("a = b / c / d").filter((t) => t.text === "/re/")).toEqual(
    [],
  );
});
