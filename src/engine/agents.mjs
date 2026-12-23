import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open, readdir, readFile, rename } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { checkControlDirectory, controlDirectory } from "../control.ts";
import { gitEnvironment } from "../environment.ts";
import { durableMkdir, publishJson, syncDirectory } from "../io.ts";
import { withProcessLock } from "../process-lock.ts";
import {
  coordinatorOf,
  discoverProject,
  projectPolicy,
  reviewersOf,
  validId,
  validTaskId,
} from "../project.ts";
import { projectAgentPrompt } from "../prompts.ts";
import { cardOwner } from "../task-card.ts";
import { dependencySatisfied, validMetadata } from "./fair-scheduler.ts";

/** Far above any record the CLI writes (text is at most 32768 characters) and
 * above the 1 MiB from which the dashboard only counts a message. */
const maxRecordBytes = 16 * 1024 * 1024;
const maxControlBytes = 64 * 1024 * 1024;
const maxGitOutput = 64 * 1024 * 1024;
const briefTextLimit = 1000;
const kinds = ["question", "answer", "update", "handoff", "request"];
function ensure(condition, message) {
  if (!condition) throw new Error(message);
}
function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: maxGitOutput,
  }).trim();
}
/** The commit a ref names, or an error that says what to pass instead. */
function commitOf(ref, cwd) {
  try {
    return git(
      ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
      cwd,
    );
  } catch {
    throw new Error(
      `--ref ${JSON.stringify(ref.slice(0, 100))} names no commit in this repository; pass a commit, branch or HEAD`,
    );
  }
}
/** A task card as committed, or an error that says how to get one there. */
function committedCard(ctx, commit, id, label) {
  const path = `${ctx.policy.tasksPath}/${id}.md`;
  try {
    return git(["show", `${commit}:${path}`], ctx.root);
  } catch {
    throw new Error(
      existsSync(join(ctx.root, path))
        ? `The task card ${path} is not committed at ${label}; commit it, then use a commit that contains it`
        : `There is no task card ${path} at ${label}; write it, commit it, then try again`,
    );
  }
}
function isAncestor(ancestor, commit, cwd) {
  try {
    git(["merge-base", "--is-ancestor", ancestor, commit], cwd);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}
/**
 * Agents can write the board, so a record may be anything: never block on a
 * FIFO and never read without a bound. Symlinks are followed.
 */
async function readBounded(path, maxBytes) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    ensure(stat.isFile(), "not a regular file");
    ensure(stat.size <= maxBytes, `larger than ${maxBytes} bytes`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
/** Name the record store-relative; never echo its content or an absolute path. */
function recordError(path, error) {
  const board = path.match(/\/((?:tasks\/[^/]+|messages)\/[^/]+)$/)?.[1];
  const name = board ? `board record ${board}` : `record ${basename(path)}`;
  if (error.code === "ENOENT")
    return Object.assign(new Error(`Missing ${name}`), { code: "ENOENT" });
  const reason =
    error instanceof SyntaxError
      ? "invalid JSON"
      : (error.code ?? error.message);
  return Object.assign(
    new Error(`Unreadable ${name} (${reason}); inspect it`),
    { code: "RECORD_UNREADABLE" },
  );
}
async function read(path, fallback, maxBytes = maxRecordBytes) {
  try {
    return JSON.parse(await readBounded(path, maxBytes));
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) return fallback;
    throw recordError(path, error);
  }
}
const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A record whose fields a command relies on; other content is never half-used. */
function objectRecord(path, value) {
  if (!isObject(value)) throw recordError(path, new Error("not a JSON object"));
  return value;
}
const readRecord = async (path) => objectRecord(path, await read(path));
/** Null when there is no such record. */
async function findRecord(path, maxBytes) {
  const value = await read(path, null, maxBytes);
  return value === null ? null : objectRecord(path, value);
}
const put = (ctx, path, value, exclusive = false) =>
  publishJson(path, value, {
    exclusive,
    directoryRoot: path.startsWith(`${ctx.store}/`) ? ctx.store : ctx.common,
  });

/** Every command and the options it takes; anything else is refused. */
const commandOptions = {
  init: [],
  assign: ["agent", "task", "owner", "ref", "text", "file"],
  scope: ["agent", "task", "paths-json"],
  schedule: ["agent", "task", "priority", "dependencies-json", "enqueued-at"],
  claim: ["agent", "task"],
  // state and commit are refused with their own explanation.
  checkpoint: ["agent", "task", "text", "file", "state", "commit"],
  status: ["agent", "task", "state", "commit", "text", "file"],
  send: ["agent", "to", "kind", "task", "reply-to", "commit", "text", "file"],
  inbox: ["agent", "task", "unanswered", "limit", "since"],
  board: [],
  brief: [],
  accept: [
    "agent",
    "task",
    "commit",
    "text",
    "file",
    "strategy",
    "integration-base",
  ],
  release: ["agent", "task", "text", "file"],
};
const readOnly = ["init", "inbox", "board", "brief"];

function options(command, args) {
  const result = {};
  for (let i = 0; i < args.length; i += 2) {
    ensure(
      args[i]?.startsWith("--") && args[i + 1] && !args[i + 1].startsWith("--"),
      "Options require --name value pairs",
    );
    const key = args[i].slice(2);
    ensure(!Object.hasOwn(result, key), `Duplicate option: ${key}`);
    ensure(
      commandOptions[command].includes(key),
      `Unknown ${command} option: --${key}; use ${commandOptions[command].map((name) => `--${name}`).join(", ") || "none"}`,
    );
    result[key] = args[i + 1];
  }
  return result;
}
function jsonOption(o, name, example) {
  try {
    return JSON.parse(o[name]);
  } catch {
    throw new Error(`--${name} requires a JSON array, e.g. '${example}'`);
  }
}
/** `missing` names the command and option to give when there is no value. */
function lane(value, missing) {
  ensure(value !== undefined, missing);
  ensure(validId(value), "Agent/owner must be a safe configured identifier");
  return value;
}
function task(value, missing = "Task ID is missing") {
  ensure(value !== undefined, missing);
  ensure(validTaskId(value), "Task must be a task-card ID, e.g. P1-01");
  return value;
}
function uuid(value) {
  ensure(/^[a-f0-9-]{36}$/.test(value ?? ""), "Invalid message ID");
  return value;
}
async function text(options, cwd) {
  ensure(
    Boolean(options.text) !== Boolean(options.file),
    "Provide exactly one of --text or --file",
  );
  const value = options.file
    ? await readFile(resolve(cwd, options.file), "utf8").catch((error) => {
        throw new Error(
          `Cannot read --file ${JSON.stringify(options.file)} (${error.code ?? error.message}); a relative path starts in the directory you run the command from`,
        );
      })
    : options.text;
  ensure(
    value.trim().length > 0 && value.length <= 32768,
    "Text must contain 1–32768 characters",
  );
  return value;
}
async function context(cwd) {
  const identity = discoverProject(cwd);
  return { ...identity, cwd, policy: projectPolicy(identity.primary) };
}

/**
 * Supervisor run state, for READING only. Under a supervised child
 * (CREWPLANE_HEADLESS_LANE) a missing control directory or state file REFUSES
 * the guard, since a child with a changed HOME or state base would otherwise
 * bypass it; outside a child, absence means no supervisor has run. Either way
 * this is an advisory guard: without an OS sandbox a same-user agent can still
 * edit the board directly.
 */
async function controlState(ctx) {
  const control = controlDirectory(ctx.primary);
  const supervised = Boolean(process.env.CREWPLANE_HEADLESS_LANE);
  if (!checkControlDirectory(control)) {
    ensure(!supervised, "Supervisor control state is unavailable; refusing");
    return null;
  }
  const state = await findRecord(join(control, "state.json"), maxControlBytes);
  ensure(
    !supervised || state !== null,
    "Supervisor control state is unavailable; refusing",
  );
  return state;
}
/** The supervisor's agent records; one it could not have written refuses the guard. */
function runRecords(state) {
  const records = state?.records ?? {};
  ensure(
    isObject(records) && Object.values(records).every(isObject),
    "Supervisor control state holds an invalid run record; run crewplane doctor",
  );
  return Object.values(records);
}
function taskPath(ctx, id, file) {
  return join(ctx.store, "tasks", task(id), file);
}
/** A stored commit as git needs it: text. */
function storedCommit(ctx, id, file, value) {
  if (typeof value !== "string")
    throw recordError(
      taskPath(ctx, id, file),
      new Error("its commit is not text"),
    );
  return value;
}
async function prepare(ctx) {
  await durableMkdir(ctx.store);
  await durableMkdir(join(ctx.store, "messages"), { root: ctx.store });
  await durableMkdir(join(ctx.store, "tasks"), { root: ctx.store });
  const path = join(ctx.store, "repository.json");
  try {
    await put(
      ctx,
      path,
      { application: "crewplane", schemaVersion: 1, gitCommonDir: ctx.common },
      true,
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const meta = await readRecord(path);
  ensure(
    meta.application === "crewplane" &&
      meta.schemaVersion === 1 &&
      meta.gitCommonDir === ctx.common,
    "Store belongs to a different Git repository or protocol version",
  );
  if (ctx.root === ctx.primary) {
    const bindingPath = join(ctx.common, "crewplane-project.json");
    const binding = await read(bindingPath, null);
    if (!binding) {
      try {
        await put(
          ctx,
          bindingPath,
          { version: 1, root: ctx.primary, common: ctx.common },
          true,
        );
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    const current = await readRecord(bindingPath);
    ensure(
      current.version === 1 &&
        current.root === ctx.primary &&
        current.common === ctx.common,
      "Primary project binding requires explicit inspection",
    );
  }
}
async function readMessage(path) {
  const message = await read(path);
  if (typeof message?.id !== "string" || typeof message.at !== "string")
    throw recordError(path, new Error("not a message"));
  return message;
}
async function messages(ctx) {
  const files = (await readdir(join(ctx.store, "messages"))).filter((f) =>
    /^[a-f0-9-]{36}\.json$/.test(f),
  );
  // Bounded concurrency: tens of thousands of messages must not exhaust
  // file descriptors under Node (the executable's runtime does not).
  const found = [];
  for (let i = 0; i < files.length; i += 256)
    found.push(
      ...(await Promise.all(
        files
          .slice(i, i + 256)
          .map((f) => readMessage(join(ctx.store, "messages", f))),
      )),
    );
  return found.sort(
    (a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id),
  );
}
/** Questions and requests nobody has answered yet, oldest first. */
function unanswered(all) {
  const answered = new Set(
    all.filter((m) => m.kind === "answer").map((m) => m.replyTo),
  );
  return all.filter(
    (m) => ["question", "request"].includes(m.kind) && !answered.has(m.id),
  );
}
async function send(ctx, value) {
  const message = {
    schemaVersion: 1,
    id: randomUUID(),
    at: new Date().toISOString(),
    ...value,
  };
  await put(
    ctx,
    join(ctx.store, "messages", `${message.id}.json`),
    message,
    true,
  );
  return message;
}
/** Close coordinator requests of one assignment that can no longer be served. */
async function closeRequests(ctx, all, id, assignment, moot, reason) {
  for (const request of unanswered(all)) {
    if (
      request.from === coordinatorOf(ctx.policy) &&
      request.kind === "request" &&
      request.task === id &&
      request.assignmentId === (assignment.id ?? assignment.at) &&
      (request.to === assignment.owner ||
        reviewersOf(ctx.policy).includes(request.to)) &&
      moot(request)
    )
      await send(ctx, {
        from: request.to,
        to: request.from,
        kind: "answer",
        task: id,
        assignmentId: request.assignmentId,
        replyTo: request.id,
        text: reason(request),
      });
  }
}
/**
 * Agents a message can reach: policy roles, configured lanes, owners named by
 * assignments or task cards, and anyone who already wrote to the board.
 */
async function knownRecipients(ctx) {
  const known = new Set([
    coordinatorOf(ctx.policy),
    ...reviewersOf(ctx.policy),
    ...Object.keys(ctx.policy.promptFiles ?? {}),
  ]);
  try {
    const control = controlDirectory(ctx.primary);
    if (checkControlDirectory(control)) {
      const config = await read(
        join(control, "config.json"),
        null,
        maxControlBytes,
      );
      for (const id of Object.keys(config?.lanes ?? {})) known.add(id);
    }
  } catch {
    // An unusable control directory names no lanes; the board still does.
  }
  for (const entry of await taskEntries(ctx)) known.add(entry.assignment.owner);
  const cards = join(ctx.primary, ctx.policy.tasksPath);
  for (const name of await readdir(cards).catch(() => [])) {
    if (!name.endsWith(".md") || !validTaskId(name.slice(0, -3))) continue;
    const card = await readBounded(join(cards, name), maxRecordBytes).catch(
      () => "",
    );
    const owner = cardOwner(card);
    if (owner) known.add(owner);
  }
  for (const message of await messages(ctx)) known.add(message.from);
  return [...known].filter(validId).sort();
}
async function requireRecipient(ctx, to) {
  if (
    to === "all" ||
    to === coordinatorOf(ctx.policy) ||
    reviewersOf(ctx.policy).includes(to)
  )
    return;
  const known = await knownRecipients(ctx);
  ensure(
    known.includes(to),
    `Unknown recipient ${to}; use all or one of: ${known.join(", ")}`,
  );
}
/** Advisory: the supervisor enforces dependencies, a manual claim only warns. */
async function dependencyWarnings(ctx, id) {
  const metadata = await read(taskPath(ctx, id, "metadata.json"), null);
  if (!validMetadata(metadata))
    return ["Scheduling metadata is invalid; dependencies were not checked"];
  const waiting = [];
  for (const dependency of metadata?.dependsOn ?? []) {
    const status = await findRecord(
      taskPath(ctx, dependency.taskId, "status.json"),
    );
    const accepted = await findRecord(
      taskPath(ctx, dependency.taskId, "accepted.json"),
    );
    if (
      !dependencySatisfied(dependency, {
        state: accepted ? "accepted" : (status?.state ?? "assigned"),
        readyCommit: status?.commit ?? null,
        acceptedCommit: accepted?.commit ?? null,
        acceptedSourceCommit: accepted?.sourceCommit ?? null,
      })
    )
      waiting.push(
        `${dependency.taskId} (${dependency.require}${dependency.commit ? ` at ${dependency.commit}` : ""})`,
      );
  }
  return waiting.length
    ? [`Published dependencies are not satisfied: ${waiting.join(", ")}`]
    : [];
}
/** Advisory: a review runs only while it names the task's frozen submission. */
async function reviewWarnings(ctx, id, commit) {
  const accepted = await findRecord(taskPath(ctx, id, "accepted.json"));
  const status = await findRecord(taskPath(ctx, id, "status.json"));
  const submitted = accepted
    ? accepted.sourceCommit
    : status?.state === "ready"
      ? status.commit
      : null;
  if (submitted === commit) return [];
  return [
    submitted
      ? `The reviewer will not start: ${id} was submitted at ${submitted}, not at ${commit}. Send the request again with --commit ${submitted}`
      : `The reviewer will not start yet: ${id} has no submission. This review runs only once ${id} is submitted at ${commit}`,
  ];
}
function mergeBase(left, right, cwd) {
  try {
    return git(["merge-base", left, right], cwd);
  } catch {
    return null;
  }
}
/** Advisory: paths a submission changes outside the coordinator's published scope. */
async function scopeWarnings(ctx, id, base, tip) {
  let scope;
  try {
    scope = await optionalScope(ctx, id);
  } catch {
    return ["Published scope is invalid; changed paths were not checked"];
  }
  if (!scope) return [];
  const outside = git(
    ["diff-tree", "-r", "-z", "--name-only", "--no-renames", base, tip, "--"],
    ctx.root,
  )
    .split("\0")
    .filter((path) => path && !insideScope(path, scope));
  if (!outside.length) return [];
  const more = outside.length - 20;
  return [
    `Changed paths outside the published scope: ${outside.slice(0, 20).join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
  ];
}
const insideScope = (path, scope) =>
  scope.some((allowed) => path === allowed || path.startsWith(`${allowed}/`));
/** Warnings belong to the command's result only, never to the stored record. */
const withWarnings = (record, warnings) =>
  warnings.length ? { ...record, warnings } : record;
async function claimed(ctx, id, agent) {
  const assignment = await readRecord(taskPath(ctx, id, "assignment.json"));
  const claim = await findRecord(taskPath(ctx, id, "claim.json"));
  ensure(claim, `Task ${id} is not claimed; claim it from its worktree first`);
  ensure(
    assignment.owner === agent && claim.agent === agent,
    "Task belongs to another lane",
  );
  ensure(
    claim.worktree === ctx.root,
    "Run task status commands from its claimed worktree",
  );
  ensure(
    !(await findRecord(taskPath(ctx, id, "accepted.json"))),
    "Task is already accepted",
  );
  return { assignment, claim };
}
function scopePaths(value) {
  ensure(
    Array.isArray(value) && value.length > 0 && value.length <= 64,
    "Scope requires 1–64 paths",
  );
  return [
    ...new Set(
      value.map((path) => {
        ensure(
          typeof path === "string" &&
            path.length > 0 &&
            path.length <= 256 &&
            // Names match literally, so brackets, braces and inner spaces are
            // safe; * and ? are refused because they are never meant so.
            !/[\\:*?]|[^\S ]/.test(path) &&
            [...path].every(
              (character) =>
                character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
            ) &&
            !isAbsolute(path),
          "Scope paths must be relative paths without backslashes, colons, the wildcards * and ?, or tabs and line breaks",
        );
        const normalized = path.replace(/\/$/, "");
        ensure(
          normalized
            .split("/")
            .every((part) => part && part !== "." && part !== ".."),
          "Scope paths must not contain traversal or empty segments",
        );
        ensure(
          normalized.split("/").every((part) => part === part.trim()),
          "Scope paths must not have a space at the start or end of a name",
        );
        return normalized;
      }),
    ),
  ];
}
async function optionalScope(ctx, id) {
  const scope = await read(taskPath(ctx, id, "scope.json"), null);
  if (scope === null) return null;
  ensure(
    scope.version === 1 &&
      scope.task === id &&
      scope.by === coordinatorOf(ctx.policy),
    `Invalid coordinator scope for ${id}`,
  );
  return scopePaths(scope.paths);
}
async function knownScope(ctx, id) {
  const paths = await optionalScope(ctx, id);
  ensure(
    paths !== null,
    `Unknown coordinator scope for ${id}; publish scope before pipelining`,
  );
  return paths;
}
async function outstandingRevision(ctx, id, agent) {
  const assignment = await readRecord(taskPath(ctx, id, "assignment.json"));
  const status = await findRecord(taskPath(ctx, id, "status.json"));
  return unanswered(await messages(ctx)).find(
    (m) =>
      m.from === coordinatorOf(ctx.policy) &&
      m.to === agent &&
      m.task === id &&
      m.kind === "request" &&
      m.assignmentId === (assignment.id ?? assignment.at) &&
      m.reviewCommit === status?.commit,
  );
}
const priorities = ["urgent-operational", "gate-critical", "normal", "low"];
function schedulingDependencies(value, ownTask) {
  ensure(
    Array.isArray(value) && value.length <= 64,
    "Dependencies require an array of at most 64 entries",
  );
  const seen = new Set();
  return value.map((dependency) => {
    ensure(
      dependency &&
        typeof dependency === "object" &&
        !Array.isArray(dependency) &&
        Object.keys(dependency).every((key) =>
          ["taskId", "require", "commit"].includes(key),
        ),
      "Invalid scheduling dependency fields",
    );
    const dependencyTask = task(dependency.taskId);
    ensure(
      dependencyTask !== ownTask && !seen.has(dependencyTask),
      "Dependencies must be distinct other tasks",
    );
    seen.add(dependencyTask);
    ensure(
      ["accepted", "ready"].includes(dependency.require),
      "Dependency require must be accepted or ready",
    );
    const commit = dependency.commit ?? null;
    ensure(
      commit === null ||
        (typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit)),
      "Dependency commit must be a full lowercase SHA or null",
    );
    ensure(
      dependency.require !== "ready" || commit !== null,
      "Ready dependency requires an exact commit",
    );
    return { taskId: dependencyTask, require: dependency.require, commit };
  });
}
function overlaps(left, right) {
  return left.some((a) =>
    right.some(
      (b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`),
    ),
  );
}
async function taskEntries(ctx) {
  const result = [];
  for (const id of await readdir(join(ctx.store, "tasks"))) {
    if (!validTaskId(id)) continue;
    const assignment = await findRecord(taskPath(ctx, id, "assignment.json"));
    if (!assignment) continue;
    result.push({
      id,
      assignment,
      claim: await findRecord(taskPath(ctx, id, "claim.json")),
      status: await findRecord(taskPath(ctx, id, "status.json")),
      accepted: await findRecord(taskPath(ctx, id, "accepted.json")),
    });
  }
  return result;
}
async function executionGuard(
  ctx,
  id,
  agent,
  revision = false,
  checkpoint = false,
) {
  const state = await controlState(ctx);
  for (const record of runRecords(state)) {
    ensure(
      record.lane !== agent ||
        record.status !== "running" ||
        (record.task === id && record.cwd === ctx.root),
      `Lane ${agent} has another running native record; wait for its checkpoint`,
    );
  }
  for (const entry of await taskEntries(ctx)) {
    if (entry.id === id) continue;
    // A worker's checkout stays with its accepted task. The primary is where the
    // coordinator works by design, so accepted work there frees it again.
    ensure(
      entry.claim?.worktree !== ctx.root ||
        (entry.accepted && ctx.root === ctx.primary),
      `Worktree already claimed by ${entry.id}; preserve frozen resources`,
    );
    if (checkpoint || entry.accepted || entry.assignment.owner !== agent)
      continue;
    ensure(
      entry.status?.state === "ready" ||
        (revision &&
          ((!entry.claim && !entry.status) ||
            (entry.status?.state === "blocked" &&
              entry.status.checkpointed === true))),
      `Lane ${agent} already has active task ${entry.id}`,
    );
    ensure(
      !overlaps(await knownScope(ctx, id), await knownScope(ctx, entry.id)),
      `Coordinator scopes overlap with ${entry.id}`,
    );
  }
}
const help = `Crewplane coordination commands (JSON output)
  crewplane agents prompt AGENT
  crewplane agents assign --agent COORDINATOR --task ID --owner WORKER --ref SHA --text BRIEF
  crewplane agents scope --agent COORDINATOR --task ID --paths-json '["src/example"]'
  crewplane agents schedule --agent COORDINATOR --task ID --priority normal [--dependencies-json '[]']
  crewplane agents claim --agent WORKER --task ID
  crewplane agents checkpoint --agent WORKER --task ID --text HANDOFF
  crewplane agents status --agent WORKER --task ID --state working|blocked|ready --text NOTE [--commit HEAD]
  crewplane agents send --agent SENDER --to RECIPIENT|all --kind question|answer|update|handoff|request [--task ID] [--reply-to UUID] [--commit SHA] --text NOTE
  crewplane agents inbox --agent AGENT [--task ID] [--unanswered true] [--since ISO-TIME] [--limit NEWEST-N]
  crewplane agents board|brief
  crewplane agents accept --agent COORDINATOR --task ID --commit SHA --text VALIDATION [--strategy ff|rebase|squash --integration-base SHA]
  crewplane agents release --agent COORDINATOR --task ID --text REASON
Use configured role IDs; --file PATH (relative to your current directory) replaces --text for multiline notes. Pin review requests to an exact SHA. Acceptance never performs Git integration. No daemon, auto-merge or auto-execution.`;

export async function main(args = process.argv.slice(2), cwd = process.cwd()) {
  const [command, ...rest] = args;
  if (!command || command === "help") return help;
  if (command === "prompt") {
    const id = lane(
      rest[0],
      "agents prompt needs an agent: crewplane agents prompt AGENT",
    );
    const ctx = await context(cwd);
    return projectAgentPrompt(ctx.primary, id, ctx.policy);
  }
  ensure(
    Object.hasOwn(commandOptions, command),
    `Unknown command: ${command}; run crewplane agents help for the list`,
  );
  const o = options(command, rest);
  const ctx = await context(cwd);
  await prepare(ctx);
  if (readOnly.includes(command)) return execute(command, o, ctx);
  try {
    return await withProcessLock(join(ctx.store, "board-mutation.lock"), () =>
      execute(command, o, ctx),
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      "Record already exists; inspect board/claim before retrying",
    );
  }
}
async function execute(command, o, ctx) {
  if (command === "init")
    return {
      store: ctx.store,
      gitCommonDir: ctx.common,
      projectRoot: ctx.primary,
      schemaVersion: 1,
    };
  if (command === "board" || command === "brief") {
    const entries = await readdir(join(ctx.store, "tasks"));
    const tasks = [];
    for (const id of entries.filter((id) => validTaskId(id)).sort()) {
      const assignment = await read(taskPath(ctx, id, "assignment.json"), null);
      if (!assignment) continue;
      tasks.push({
        task: id,
        assignment,
        claim: await read(taskPath(ctx, id, "claim.json"), null),
        status: await read(taskPath(ctx, id, "status.json"), null),
        accepted: await read(taskPath(ctx, id, "accepted.json"), null),
        scheduling: await read(taskPath(ctx, id, "metadata.json"), null),
        scope: await read(taskPath(ctx, id, "scope.json"), null),
      });
    }
    const all = await messages(ctx);
    if (command === "brief")
      return {
        store: ctx.store,
        tasks: tasks.map((t) => ({
          task: t.task,
          owner: t.assignment.owner,
          state: t.accepted
            ? "accepted"
            : (t.status?.state ?? (t.claim ? "claimed" : "assigned")),
          commit: t.accepted?.commit ?? t.status?.commit ?? null,
          scheduling: t.scheduling,
        })),
        unanswered: unanswered(all).map((m) =>
          m.text?.length > briefTextLimit
            ? { ...m, text: m.text.slice(0, briefTextLimit), truncated: true }
            : m,
        ),
        recent: all.slice(-5).map((m) => ({
          id: m.id,
          from: m.from,
          to: m.to,
          kind: m.kind,
          task: m.task,
          at: m.at,
        })),
      };
    return {
      store: ctx.store,
      messages: all,
      tasks,
      unanswered: unanswered(all),
    };
  }
  const agent = lane(o.agent, `agents ${command} needs --agent ID`);
  // Advisory, like controlState: a child can change its own environment.
  const supervised = process.env.CREWPLANE_HEADLESS_LANE;
  ensure(
    !supervised || agent === supervised || command === "inbox",
    `Supervised agent ${supervised} cannot act as ${agent}`,
  );
  ensure(
    !reviewersOf(ctx.policy).includes(agent) ||
      ["inbox", "send"].includes(command),
    "Verification roles only read the board and send findings",
  );
  if (command === "inbox") {
    if (o.task) task(o.task);
    ensure(
      [undefined, "true", "false"].includes(o.unanswered),
      "--unanswered must be true or false",
    );
    const limit = o.limit === undefined ? null : Number(o.limit);
    ensure(
      limit === null || (/^\d+$/.test(o.limit) && limit >= 1),
      "--limit must be a positive integer",
    );
    const since = o.since === undefined ? null : Date.parse(o.since);
    ensure(
      since === null || Number.isFinite(since),
      "--since must be an ISO 8601 time",
    );
    const all = await messages(ctx);
    const found = (o.unanswered === "true" ? unanswered(all) : all).filter(
      (m) =>
        (m.to === agent || m.to === "all") &&
        (!o.task || m.task === o.task) &&
        (since === null || Date.parse(m.at) >= since),
    );
    return limit === null ? found : found.slice(-limit);
  }
  if (command === "send") {
    const to =
      o.to === "all" ? "all" : lane(o.to, "agents send needs --to RECIPIENT");
    ensure(
      kinds.includes(o.kind),
      `Unknown message kind; use ${kinds.join(", ")}`,
    );
    if (o.task) task(o.task);
    let messageTask = o.task ?? null;
    if (o.kind === "question" && !messageTask)
      ensure(
        !(await taskEntries(ctx)).some(
          (entry) => entry.assignment.owner === agent && !entry.accepted,
        ),
        "Task owners must scope blocking questions with --task",
      );
    let parent;
    if (o.kind === "answer")
      ensure(
        o["reply-to"] || (agent === coordinatorOf(ctx.policy) && messageTask),
        "Answers require --reply-to UUID or a coordinator task decision",
      );
    if (o["reply-to"]) {
      parent = await readRecord(
        join(ctx.store, "messages", `${uuid(o["reply-to"])}.json`),
      );
      ensure(
        o.kind === "answer"
          ? !messageTask || messageTask === parent.task
          : !messageTask || !parent.task || messageTask === parent.task,
        "Reply task must match the question/request",
      );
      messageTask ??= parent.task;
      ensure(
        to === parent.from || (to === "all" && parent.to === "all"),
        "Reply to the original sender; broadcast only for an original broadcast",
      );
      const parentAssignment = parent.task
        ? await findRecord(taskPath(ctx, parent.task, "assignment.json"))
        : null;
      const coordinatorTriage =
        agent === coordinatorOf(ctx.policy) &&
        o.kind === "answer" &&
        parent.kind === "question" &&
        parent.task &&
        to === parent.from &&
        parentAssignment?.owner === parent.from &&
        parent.assignmentId === (parentAssignment.id ?? parentAssignment.at) &&
        !(await findRecord(taskPath(ctx, parent.task, "accepted.json")));
      ensure(
        parent.to === agent || parent.to === "all" || coordinatorTriage,
        "Message was addressed to another lane",
      );
      if (o.kind === "answer")
        ensure(
          ["question", "request"].includes(parent.kind),
          "Answers must reference a question/request",
        );
    } else await requireRecipient(ctx, to);
    const taskAssignment = messageTask
      ? await findRecord(taskPath(ctx, messageTask, "assignment.json"))
      : null;
    if (o.kind === "answer" && !parent)
      ensure(
        taskAssignment?.owner === to,
        "Coordinator task decisions must address the current owner",
      );
    const boundAssignment =
      parent?.assignmentId ??
      ((taskAssignment?.owner === agent &&
        ["question", "request"].includes(o.kind)) ||
      (o.kind === "answer" && !parent)
        ? (taskAssignment?.id ?? taskAssignment?.at)
        : undefined);
    const authorRequest =
      agent === coordinatorOf(ctx.policy) &&
      o.kind === "request" &&
      messageTask &&
      !reviewersOf(ctx.policy).includes(to) &&
      to !== "all";
    const coordinatorTaskRequest =
      agent === coordinatorOf(ctx.policy) &&
      o.kind === "request" &&
      messageTask;
    const targetAssignment = coordinatorTaskRequest
      ? await (authorRequest ? readRecord : findRecord)(
          taskPath(ctx, messageTask, "assignment.json"),
        )
      : null;
    const targetStatus = authorRequest
      ? await findRecord(taskPath(ctx, messageTask, "status.json"))
      : null;
    if (authorRequest)
      ensure(
        targetAssignment.owner === to,
        "Request must target current assignment owner",
      );
    if (
      agent === coordinatorOf(ctx.policy) &&
      o.kind === "request" &&
      reviewersOf(ctx.policy).includes(to)
    )
      ensure(
        o.commit && messageTask,
        "Reviewer requests require --task and exact --commit",
      );
    if (authorRequest && targetStatus?.state === "ready")
      ensure(o.commit, "Author corrections require exact --commit");
    let reviewCommit;
    if (o.commit !== undefined) {
      ensure(
        agent === coordinatorOf(ctx.policy) &&
          (reviewersOf(ctx.policy).includes(to) || authorRequest) &&
          o.kind === "request" &&
          messageTask,
        "Only coordinator task requests may pin a commit",
      );
      reviewCommit = git(
        ["rev-parse", "--verify", "--end-of-options", `${o.commit}^{commit}`],
        ctx.root,
      );
      ensure(/^[a-f0-9]{40}$/.test(reviewCommit), "Invalid review commit");
    }
    if (authorRequest && o.commit)
      ensure(
        targetStatus?.state === "ready" && reviewCommit === targetStatus.commit,
        "Author correction must pin current frozen submission",
      );
    const warnings =
      reviewCommit && !authorRequest
        ? await reviewWarnings(ctx, messageTask, reviewCommit)
        : [];
    const sent = await send(ctx, {
      ...(targetAssignment || boundAssignment
        ? {
            assignmentId: targetAssignment
              ? (targetAssignment.id ?? targetAssignment.at)
              : boundAssignment,
          }
        : {}),
      from: agent,
      to,
      kind: o.kind,
      ...(reviewCommit ? { reviewCommit } : {}),
      task: messageTask,
      replyTo: o["reply-to"] ?? null,
      text: await text(o, ctx.cwd),
    });
    return withWarnings(sent, warnings);
  }
  const id = task(o.task, `agents ${command} needs --task ID`);
  if (command === "schedule") {
    ensure(
      agent === coordinatorOf(ctx.policy),
      "Only the coordinator publishes scheduling metadata",
    );
    // Require an actual committed task card; a priority entry does not authorize implementation.
    committedCard(ctx, "HEAD", id, "HEAD");
    ensure(priorities.includes(o.priority), "Unknown scheduling priority");
    const prior = await read(taskPath(ctx, id, "metadata.json"), null);
    const assignment = await findRecord(taskPath(ctx, id, "assignment.json"));
    const enqueuedAt =
      prior?.enqueuedAt ??
      (o["enqueued-at"] === undefined
        ? assignment
          ? Date.parse(assignment.at)
          : Date.now()
        : Number(o["enqueued-at"]));
    ensure(
      Number.isSafeInteger(enqueuedAt) &&
        enqueuedAt >= 0 &&
        enqueuedAt <= Date.now(),
      "Enqueue time must be a nonfuture epoch millisecond integer",
    );
    ensure(
      !prior ||
        o["enqueued-at"] === undefined ||
        Number(o["enqueued-at"]) === prior.enqueuedAt,
      "Existing enqueue time is immutable",
    );
    const dependsOn = schedulingDependencies(
      o["dependencies-json"] === undefined
        ? (prior?.dependsOn ?? [])
        : jsonOption(o, "dependencies-json", "[]"),
      id,
    );
    const metadata = {
      version: 1,
      priority: o.priority,
      dependsOn,
      reviewOf: null,
      enqueuedAt,
      updatedBy: coordinatorOf(ctx.policy),
    };
    await put(ctx, taskPath(ctx, id, "metadata.json"), metadata);
    return metadata;
  }
  if (command === "scope") {
    ensure(
      agent === coordinatorOf(ctx.policy),
      "Only the coordinator publishes scope",
    );
    const paths = scopePaths(jsonOption(o, "paths-json", '["src/example"]'));
    // Known scopes are exclusive across lanes as well as pipelined submissions.
    // Unknown legacy cross-lane scopes remain governed by the engineering protocol.
    const entries = await taskEntries(ctx);
    const own = entries.find((entry) => entry.id === id);
    for (const entry of entries) {
      if (entry.id === id || entry.accepted) continue;
      const otherPaths =
        own && !own.accepted && entry.assignment.owner === own.assignment.owner
          ? await knownScope(ctx, entry.id)
          : await optionalScope(ctx, entry.id);
      if (otherPaths)
        ensure(
          !overlaps(paths, otherPaths),
          `Coordinator scopes overlap with ${entry.id}`,
        );
    }
    const scope = {
      version: 1,
      task: id,
      paths,
      at: new Date().toISOString(),
      by: coordinatorOf(ctx.policy),
    };
    await put(ctx, taskPath(ctx, id, "scope.json"), scope);
    return scope;
  }
  if (command === "assign") {
    ensure(
      agent === coordinatorOf(ctx.policy),
      "Only the coordinator assigns tasks",
    );
    const owner = lane(o.owner, "agents assign needs --owner ID");
    ensure(
      !reviewersOf(ctx.policy).includes(owner),
      "Send reviewers a pinned verification request; do not assign implementation ownership",
    );
    ensure(o.ref, "Assignment requires an approved --ref commit");
    const baseCommit = commitOf(o.ref, ctx.root);
    const primaryHead = git(["rev-parse", "HEAD"], ctx.primary);
    try {
      git(["merge-base", "--is-ancestor", baseCommit, primaryHead], ctx.root);
    } catch {
      throw new Error("Assignment base must be primary HEAD or its ancestor");
    }
    const card = committedCard(
      ctx,
      baseCommit,
      id,
      `--ref ${baseCommit.slice(0, 12)}`,
    );
    const named = cardOwner(card);
    ensure(
      named === owner,
      named
        ? `Owner does not match the committed task card, which names ${named}`
        : `The committed task card has no owner field; start a line with "Owner: ${owner}" and commit it`,
    );
    for (const entry of await taskEntries(ctx)) {
      if (entry.id === id || entry.accepted) continue;
      if (entry.assignment.owner === owner) {
        ensure(
          entry.status?.state === "ready",
          `Lane ${owner} already has active task ${entry.id}`,
        );
        ensure(
          !overlaps(await knownScope(ctx, id), await knownScope(ctx, entry.id)),
          `Coordinator scopes overlap with ${entry.id}`,
        );
      } else {
        const mine = await optionalScope(ctx, id),
          other = await optionalScope(ctx, entry.id);
        if (mine && other)
          ensure(
            !overlaps(mine, other),
            `Coordinator scopes overlap with ${entry.id}`,
          );
      }
    }
    const assignment = {
      id: randomUUID(),
      task: id,
      owner,
      baseCommit,
      at: new Date().toISOString(),
      text: await text(o, ctx.cwd),
    };
    await put(ctx, taskPath(ctx, id, "assignment.json"), assignment, true);
    return assignment;
  }
  const assignment = await findRecord(taskPath(ctx, id, "assignment.json"));
  ensure(assignment, `Task ${id} is not assigned`);
  if (command === "claim") {
    ensure(agent === assignment.owner, "Assigned to another lane");
    ensure(
      agent === coordinatorOf(ctx.policy) || ctx.root !== ctx.primary,
      "Workers must use isolated linked worktrees, not the primary checkout",
    );
    const base = storedCommit(
      ctx,
      id,
      "assignment.json",
      assignment.baseCommit,
    );
    git(["merge-base", "--is-ancestor", base, "HEAD"], ctx.root);
    await executionGuard(ctx, id, agent);
    const branch = git(["branch", "--show-current"], ctx.root);
    ensure(branch, "Claim requires a named branch");
    const claim = {
      agent,
      task: id,
      worktree: ctx.root,
      branch,
      at: new Date().toISOString(),
    };
    const warnings = await dependencyWarnings(ctx, id);
    await put(ctx, taskPath(ctx, id, "claim.json"), claim, true);
    return withWarnings(claim, warnings);
  }
  if (command === "release") {
    ensure(
      agent === coordinatorOf(ctx.policy),
      "Only the coordinator releases abandoned work",
    );
    ensure(
      !(await findRecord(taskPath(ctx, id, "accepted.json"))),
      "Accepted work needs a new task, not release",
    );
    const runtime = await controlState(ctx);
    ensure(
      !runRecords(runtime).some(
        (r) =>
          r.task === id &&
          (r.status === "running" ||
            r.pid ||
            r.processGroupId ||
            r.cleanupUnverified),
      ),
      "Cannot release task with a running native record or retained native ownership",
    );
    const note = await text(o, ctx.cwd);
    await closeRequests(
      ctx,
      await messages(ctx),
      id,
      assignment,
      () => true,
      (request) =>
        `Closed by coordinator release of assignment ${request.assignmentId}. No task completion or review is inferred. ${note}`,
    );
    const archive = join(ctx.store, "archive", `${id}-${randomUUID()}`);
    await durableMkdir(dirname(archive), { root: ctx.store });
    await rename(dirname(taskPath(ctx, id, "assignment.json")), archive);
    await syncDirectory(join(ctx.store, "tasks"));
    await syncDirectory(dirname(archive));
    await send(ctx, {
      from: agent,
      to: "all",
      kind: "update",
      task: id,
      replyTo: null,
      text: `Released task; prior state archived at ${archive}. ${note}`,
    });
    return { archive };
  }
  if (command === "accept") {
    const primaryHead = git(["rev-parse", "HEAD"], ctx.primary);
    ensure(
      git(["rev-parse", "HEAD"], ctx.root) === primaryHead,
      "Acceptance requires the current primary integration HEAD, not an unintegrated worktree tip",
    );
    ensure(
      agent === coordinatorOf(ctx.policy),
      "Only the coordinator accepts integration",
    );
    const status = await findRecord(taskPath(ctx, id, "status.json"));
    ensure(
      status?.state === "ready" && status.commit,
      "Task must be ready with a handoff commit",
    );
    ensure(o.commit, "Acceptance requires --commit integration-SHA");
    const commit = git(
      ["rev-parse", "--verify", `${o.commit}^{commit}`],
      ctx.root,
    );
    ensure(
      commit === git(["rev-parse", "HEAD"], ctx.root),
      "Accept current integration HEAD only",
    );
    const strategy = o.strategy || "ff";
    ensure(
      ["ff", "rebase", "squash"].includes(strategy),
      "Unknown integration strategy",
    );
    ensure(
      strategy === "ff" || o["integration-base"],
      "Rewritten integration requires --integration-base before integration",
    );
    const assignedBase = storedCommit(
      ctx,
      id,
      "assignment.json",
      assignment.baseCommit,
    );
    const submitted = storedCommit(ctx, id, "status.json", status.commit);
    const integrationBase = git(
      [
        "rev-parse",
        "--verify",
        `${o["integration-base"] || assignedBase}^{commit}`,
      ],
      ctx.root,
    );
    git(
      ["merge-base", "--is-ancestor", assignedBase, integrationBase],
      ctx.root,
    );
    git(["merge-base", "--is-ancestor", integrationBase, commit], ctx.root);
    ensure(
      git(
        ["rev-list", "--merges", `${integrationBase}..${commit}`],
        ctx.root,
      ) === "",
      "Integration must not introduce merge commits",
    );
    if (strategy === "ff") {
      ensure(
        isAncestor(submitted, commit, ctx.root),
        "Integration HEAD does not contain the ready handoff",
      );
      // A base that already holds the submission would leave the merge check
      // above nothing to look at. Only an empty submission may look like that.
      ensure(
        !isAncestor(submitted, integrationBase, ctx.root) ||
          isAncestor(submitted, assignedBase, ctx.root),
        "Integration base already contains the ready handoff; use the base before integration",
      );
    } else {
      const sourceBase = git(
        ["merge-base", submitted, integrationBase],
        ctx.root,
      );
      // Modes, full blob ids and paths identify a change as exactly as a
      // binary patch does, without holding its content in memory.
      const diff = (base, tip) =>
        git(
          ["diff-tree", "-r", "--raw", "-z", "--no-renames", base, tip, "--"],
          ctx.root,
        );
      const sourceDiff = diff(sourceBase, submitted);
      ensure(
        sourceDiff && sourceDiff === diff(integrationBase, commit),
        "Integrated changes differ from ready handoff; refresh and review handoff",
      );
      if (strategy === "squash")
        ensure(
          git(
            ["rev-list", "--count", `${integrationBase}..${commit}`],
            ctx.root,
          ) === "1",
          "Squash integration requires one resulting commit",
        );
    }
    ensure(
      git(["status", "--porcelain"], ctx.root) === "",
      "Integration worktree must be clean",
    );
    const accepted = {
      agent,
      task: id,
      commit,
      sourceCommit: submitted,
      strategy,
      integrationBase,
      at: new Date().toISOString(),
      text: await text(o, ctx.cwd),
    };
    const warnings = await scopeWarnings(
      ctx,
      id,
      mergeBase(submitted, integrationBase, ctx.root) ?? assignedBase,
      submitted,
    );
    const all = await messages(ctx);
    await put(ctx, taskPath(ctx, id, "accepted.json"), accepted, true);
    await closeRequests(
      ctx,
      all,
      id,
      assignment,
      () => true,
      () =>
        `Closed by coordinator acceptance of ${submitted}. No review is inferred.`,
    );
    return withWarnings(accepted, warnings);
  }
  ensure(["status", "checkpoint"].includes(command), "Unknown task action");
  const checkpointing = command === "checkpoint";
  if (checkpointing) {
    ensure(
      !o.state && !o.commit,
      "Checkpoint records blocked state without a new submission SHA",
    );
    o.state = "blocked";
  }
  await claimed(ctx, id, agent);
  ensure(
    ["working", "blocked", "ready"].includes(o.state),
    "State must be working, blocked or ready",
  );
  const previous = await findRecord(taskPath(ctx, id, "status.json"));
  const revising = previous?.state === "ready" && o.state === "working";
  let revision;
  if (o.state === "working") {
    await executionGuard(
      ctx,
      id,
      agent,
      revising ||
        previous?.state === "blocked" ||
        !!previous?.revisionRequestId,
    );
    if (revising) {
      revision = await outstandingRevision(ctx, id, agent);
      ensure(
        revision,
        "Frozen submission requires an outstanding coordinator revision request",
      );
    }
  }
  if (checkpointing) {
    ensure(
      previous?.state !== "ready",
      "Frozen submission requires an explicit working revision transition through its original claim",
    );
    await executionGuard(ctx, id, agent, false, true);
  }
  let commit = null;
  if (o.state === "ready") {
    ensure(o.commit, "Ready requires --commit HEAD (or exact SHA)");
    commit = git(["rev-parse", "--verify", `${o.commit}^{commit}`], ctx.root);
    ensure(
      commit === git(["rev-parse", "HEAD"], ctx.root),
      "Ready commit must be current worktree HEAD",
    );
    ensure(
      git(["status", "--porcelain"], ctx.root) === "",
      "Commit or remove task-local changes before ready",
    );
  }
  if (
    previous?.state === "ready" &&
    (o.state !== "ready" || commit !== previous.commit)
  ) {
    if (o.state !== "working") await executionGuard(ctx, id, agent);
    ensure(
      o.state === "working",
      "Frozen submission requires an explicit working revision transition through its original claim",
    );
  }
  const status = {
    agent,
    task: id,
    state: o.state,
    ...(revision
      ? {
          revisionRequestId: revision.id,
          revisionCommit: revision.reviewCommit,
        }
      : previous?.revisionRequestId
        ? {
            revisionRequestId: previous.revisionRequestId,
            revisionCommit: previous.revisionCommit,
          }
        : {}),
    ...(checkpointing ? { checkpointed: true } : {}),
    commit,
    at: new Date().toISOString(),
    text: await text(o, ctx.cwd),
  };
  // Read everything that can fail before the first write.
  let warnings = [];
  let all = [];
  if (commit) {
    const fork = mergeBase(
      commit,
      git(["rev-parse", "HEAD"], ctx.primary),
      ctx.root,
    );
    warnings = await scopeWarnings(
      ctx,
      id,
      fork && fork !== commit
        ? fork
        : storedCommit(ctx, id, "assignment.json", assignment.baseCommit),
      commit,
    );
    all = await messages(ctx);
  }
  const event = await send(ctx, {
    from: agent,
    to: coordinatorOf(ctx.policy),
    kind: o.state === "ready" ? "handoff" : "update",
    task: id,
    replyTo: null,
    text: status.text,
    state: status.state,
    ...(checkpointing ? { checkpointed: true } : {}),
    commit,
  });
  await put(ctx, taskPath(ctx, id, "status.json"), {
    ...status,
    messageId: event.id,
  });
  // A new submission serves the author's corrections and leaves reviews of
  // any other commit without a subject. Repeating the same submission closes
  // only the correction it served.
  if (commit)
    await closeRequests(
      ctx,
      all,
      id,
      assignment,
      (request) =>
        request.to === agent
          ? previous?.state !== "ready" ||
            request.id === previous.revisionRequestId
          : previous?.state !== "ready" && request.reviewCommit !== commit,
      (request) =>
        request.to === agent
          ? `Superseded by frozen submission ${commit}`
          : `Closed: the author submitted ${commit}, which replaces ${request.reviewCommit}. No review is inferred.`,
    );
  return withWarnings(status, warnings);
}

if (import.meta.main) {
  try {
    const result = await main();
    console.log(
      typeof result === "string" ? result : JSON.stringify(result, null, 2),
    );
  } catch (error) {
    console.error(`agents: ${error.message}`);
    process.exitCode = 1;
  }
}
