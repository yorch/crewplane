import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Board, LiveTask } from "../contracts.ts";
import { checkControlDirectory, controlDirectory } from "../control.ts";
import { gitEnvironment } from "../environment.ts";
import type { PlanParser } from "../ports.ts";
import { readPrivateJson } from "../private-json.ts";
import {
  coordinatorOf,
  defaultPolicy,
  discoverProject,
  projectPolicy,
} from "../project.ts";
import {
  cardCancelled,
  cardFinished,
  cardOwner,
  cardStatus,
} from "../task-card.ts";
import { main as coordination } from "./agents.ts";
import {
  normalizeConfig,
  normalizeState,
  readHeadless,
} from "./dashboard/headless.ts";
import {
  schedulingFingerprint,
  schedulingReason,
  taskAllowed,
} from "./scheduling.ts";
import { watchdogHealth } from "./watchdog/dashboard.ts";

export type { Board, LiveTask, Message } from "../contracts.ts";

const projectReadLimit = 1024 * 1024;
/** Read a project document without following a final symlink, escaping the project, or reading unbounded/special files. */
async function readProjectFile(root: string, path: string): Promise<string> {
  const real = await realpath(join(root, path));
  const within = relative(await realpath(root), real);
  // Only a whole ".." segment leaves the root; "..notes" is an ordinary name.
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
    throw new Error("Project document escapes the project root");
  const handle = await open(
    real,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > projectReadLimit)
      throw new Error("Project document is not a bounded regular file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export interface DocumentProblem {
  path: string;
  reason: string;
}

/** Never throws for a bad document: a missing file is empty, anything else is reported as a problem. */
async function readProjectDocument(
  root: string,
  path: string,
  problems: DocumentProblem[],
): Promise<string> {
  try {
    return await readProjectFile(root, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    problems.push({
      path,
      reason: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

export function parseTask(id: string, markdown: string, live?: LiveTask) {
  const documentedStatus = cardStatus(markdown) ?? "Not started";
  const state = live?.accepted
    ? "completed"
    : live?.status?.state === "ready"
      ? "review"
      : live?.status?.state === "blocked"
        ? "blocked"
        : live?.status?.state === "working"
          ? "working"
          : live?.assignment
            ? "assigned"
            : cardFinished(markdown)
              ? cardCancelled(markdown)
                ? "cancelled"
                : "completed"
              : /^in progress\b/i.test(documentedStatus)
                ? "working"
                : "todo";
  return {
    id,
    title: markdown.split("\n")[0]?.replace(/^#\s*/, "").trim() || id,
    owner: live?.assignment.owner ?? cardOwner(markdown) ?? "—",
    phase:
      markdown.match(/^Phase:\s*([A-Za-z0-9_-]+)/m)?.[1] ??
      id.match(/^P(\d+)-/)?.[1] ??
      "unphased",
    state,
    documentedStatus,
    goal: markdown.match(/^Goal:\s*(.+)/m)?.[1] ?? "See task card",
    dependencies:
      markdown.match(/^(?:Prerequisites|Dependencies):\s*(.+)/m)?.[1] ??
      "None listed on the task card",
    scheduling: {
      code: "unknown",
      label: "Scheduling observation unavailable",
    },
    markdown,
    live: live ?? null,
  };
}

export function plannedTasks(
  parser: PlanParser,
  plan: string,
  existingIds: Set<string>,
) {
  return parser(plan, existingIds).map((card) =>
    parseTask(card.id, card.markdown),
  );
}

interface MonitorAlert {
  key: string;
  kind: string;
  agent: string;
  task: string | null;
  text: string;
}
/** The known fields of an alert, or nothing when one is missing or mistyped. */
function monitorAlert(value: unknown): MonitorAlert[] {
  const alert = value as MonitorAlert | null;
  if (
    typeof alert?.key !== "string" ||
    typeof alert.kind !== "string" ||
    typeof alert.agent !== "string" ||
    typeof alert.text !== "string" ||
    !(alert.task === null || typeof alert.task === "string")
  )
    return [];
  const { key, kind, agent, task, text } = alert;
  return [{ key, kind, agent, task, text }];
}

/** Agents can write the monitor's snapshot, so only checked fields leave here. */
export async function monitorStatus(store: string, now = new Date()) {
  const read = readPrivateJson(join(store, "monitor/latest.json"));
  const value = read.kind === "value" ? read.value : null;
  const { running, checkedAt, intervalSeconds, alerts, error } = (value ??
    {}) as Record<string, unknown>;
  if (
    typeof checkedAt !== "string" ||
    !Number.isFinite(Date.parse(checkedAt)) ||
    typeof intervalSeconds !== "number" ||
    intervalSeconds < 1 ||
    !Array.isArray(alerts)
  )
    return {
      state: read.kind === "absent" ? "not-started" : "unavailable",
      checkedAt: null,
      alerts: [],
      error: null,
    };
  const stale =
    now.getTime() - Date.parse(checkedAt) > (intervalSeconds * 2 + 5) * 1000;
  return {
    checkedAt,
    alerts: alerts.flatMap(monitorAlert),
    error: typeof error === "string" ? error : null,
    state: !running ? "stopped" : stale ? "stale" : error ? "error" : "running",
  };
}

export const headlessStatus = readHeadless;

export interface SnapshotOptions {
  /** Roadmap-format parsers keyed by policy `roadmapFormat`; none are built in. */
  planParsers?: Readonly<Record<string, PlanParser>>;
  /**
   * The board cannot be read: report only the agents and the supervisor, with
   * no tasks or messages. For a display that must still offer to halt them.
   */
  withoutBoard?: boolean;
}

/**
 * What a presentation layer needs beyond the snapshot to build its own views
 * (the dashboard's graphs and message window): never read by core policy.
 */
export interface SnapshotContext {
  configured: ReturnType<typeof normalizeConfig> | null;
  /** The persisted supervisor state, for what only the dashboard shows. */
  runtime: ReturnType<typeof normalizeState> | null;
  policy: ReturnType<typeof projectPolicy>;
  /** Ids of the assignments not yet accepted (the board's, cards or not). */
  assignmentIds: string[];
  /** Ids of the accepted tasks (the board's, cards or not). */
  acceptedTasks: ReadonlySet<string>;
  /** Owner of every task still open; null when the board was not read. */
  taskOwners: ReadonlyMap<string, string> | null;
  /** The coordination store the board was read from (so a presentation layer never rediscovers it). */
  store: string;
}

/**
 * The board as core policy reads it: every message and every open question,
 * raw and unbounded, exactly as the coordination store holds them. Anything
 * that bounds, projects or cuts messages for a display belongs to that
 * display (the dashboard builds its view on top of this, never inside it).
 */
export async function snapshot(root: string, options: SnapshotOptions = {}) {
  return (await snapshotWithContext(root, options)).view;
}

/** The project's policy, or the defaults when it cannot be loaded. */
function usablePolicy(root: string) {
  try {
    return projectPolicy(root);
  } catch {
    return defaultPolicy;
  }
}

export async function snapshotWithContext(
  root: string,
  options: SnapshotOptions = {},
) {
  const withoutBoard = options.withoutBoard === true;
  const board: Board = withoutBoard
    ? {
        store: discoverProject(root, { lenientStore: true }).store,
        tasks: [],
        messages: [],
        unanswered: [],
      }
    : ((await coordination(["board"], root)) as Board);
  const documentProblems: DocumentProblem[] = [];
  const policy = withoutBoard ? usablePolicy(root) : projectPolicy(root);
  const cards = (
    withoutBoard
      ? []
      : await readdir(join(root, policy.tasksPath)).catch((error) => {
          if (error.code === "ENOENT") return [];
          throw error;
        })
  )
    .filter((f) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}\.md$/.test(f))
    .sort();
  const tasks = await Promise.all(
    cards.map(async (file) => {
      const id = file.slice(0, -3);
      return parseTask(
        id,
        await readProjectDocument(
          root,
          join(policy.tasksPath, file),
          documentProblems,
        ),
        board.tasks.find((t) => t.task === id),
      );
    }),
  );
  const plan = await readProjectDocument(
    root,
    policy.planPath,
    documentProblems,
  );
  const parser = Object.hasOwn(
    options.planParsers ?? {},
    policy.roadmapFormat ?? "none",
  )
    ? options.planParsers?.[policy.roadmapFormat ?? "none"]
    : undefined;
  if (parser)
    tasks.push(
      ...plannedTasks(parser, plan, new Set(tasks.map((task) => task.id))),
    );
  tasks.sort((a, b) => a.id.localeCompare(b.id));
  // Control state is read from the private per-user directory, never the store.
  const control = controlDirectory(root);
  const usable = (() => {
    try {
      checkControlDirectory(control);
      return true;
    } catch {
      return false; // unsafe control directory: treated as unavailable
    }
  })();
  const [runtime, configured] = await Promise.all([
    usable
      ? readFile(join(control, "state.json"), "utf8")
          .then((s) => normalizeState(JSON.parse(s)))
          .catch(() => null)
      : null,
    usable
      ? readFile(join(control, "config.json"), "utf8")
          .then((s) => normalizeConfig(JSON.parse(s)))
          .catch(() => null)
      : null,
  ]);
  const observed = tasks.map((task) => ({
    ...task,
    scheduling: schedulingReason(task, runtime, configured),
    /** Whether the allowlist lets an agent run it; null when none is known. */
    allowed: taskAllowed(task.id, runtime, configured),
  }));
  const acceptedTasks = new Set(
    board.tasks.filter((t) => t.accepted).map((t) => t.task),
  );
  const taskOwners = new Map(
    board.tasks
      .filter((t) => !t.accepted)
      .map((t) => [t.task, t.assignment.owner]),
  );
  const openOwners = withoutBoard ? null : taskOwners;
  const headless = await headlessStatus(
    control,
    [...taskOwners.values()],
    acceptedTasks,
    openOwners,
  );
  // Branch names are decoration: a slow or failing git must not fail the snapshot.
  let worktreeList = "";
  try {
    worktreeList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: root,
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: 10000,
    });
  } catch {
    worktreeList = "";
  }
  const worktrees = worktreeList.split("\n\n").map((entry) => ({
    path: entry.match(/^worktree (.+)$/m)?.[1],
    branch: entry.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? "detached",
  }));
  const agents = headless.lanes.map((lane) => {
    const task =
      board.tasks.find((t) => t.task === lane.task) ??
      board.tasks.find((t) => t.assignment.owner === lane.lane && !t.accepted);
    const worktree = lane.worktree ?? task?.claim?.worktree ?? null;
    return {
      ...lane,
      task: lane.task ?? task?.task ?? null,
      worktree,
      branch: worktrees.find((w) => w.path === worktree)?.branch ?? null,
      taskStatus: task?.accepted
        ? "accepted"
        : (task?.status?.state ?? (task ? "assigned" : null)),
      reason:
        task?.accepted && lane.status === "idle"
          ? "Last task accepted; no active native run"
          : lane.reason,
      assignments: board.tasks
        .filter((t) => t.assignment.owner === lane.lane && !t.accepted)
        .map((t) => ({ task: t.task, state: t.status?.state ?? "assigned" })),
      acceptedCommit: task?.accepted?.commit ?? null,
    };
  });
  const view = {
    coordinator: coordinatorOf(configured ?? policy),
    updatedAt: new Date().toISOString(),
    monitor: await monitorStatus(board.store),
    watchdog: await watchdogHealth(control),
    headless: {
      ...headless,
      configState:
        !runtime?.scheduling || !configured
          ? "unknown (runtime provenance unavailable)"
          : runtime.scheduling.fingerprint === schedulingFingerprint(configured)
            ? "current"
            : ["stopped", "not-started"].includes(headless.state)
              ? "loads on next start (disk config differs from what the last run loaded)"
              : "reload required (disk config differs from runtime)",
      lanes: agents,
    },
    tasks: observed,
    messages: board.messages,
    unanswered: board.unanswered,
    orphanAssignments: board.tasks.filter(
      (t) => !tasks.some((card) => card.id === t.task),
    ),
    milestoneStatus: await readProjectDocument(
      root,
      policy.statusPath,
      documentProblems,
    ),
    documentProblems,
  };
  const context: SnapshotContext = {
    configured,
    runtime,
    policy,
    assignmentIds: board.tasks.flatMap((t) =>
      !t.accepted && t.assignment?.id ? [t.assignment.id] : [],
    ),
    acceptedTasks,
    taskOwners: openOwners,
    store: board.store,
  };
  return { view, context };
}
