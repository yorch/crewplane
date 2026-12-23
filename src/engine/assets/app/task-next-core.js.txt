// What to do next about a task, in words and commands. Pure. The server checks
// the facts (`taskSteps` in the snapshot); a command is built only from plain
// identifiers and commit hashes, and every text in it is quoted.
import { plain, quote } from "./answer-core.js";
import { shortHash } from "./format.js";

const isSha = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const ASSIGNABLE = "Do what the task card says";

/** Marks a task whose agent needs somebody, by the code of its scheduling. */
const AGENT_MARKS = {
  "agent-decision": { text: "Needs your decision", tone: "warning" },
  "agent-cancelled": { text: "Run cancelled", tone: "warning" },
  "agent-failed": { text: "Agent failed", tone: "danger" },
  "agent-no-progress": { text: "Agent stopped", tone: "danger" },
  paused: { text: "Agent on hold", tone: "warning" },
};
export const agentMark = (task) =>
  Object.hasOwn(AGENT_MARKS, task?.scheduling?.code ?? "")
    ? AGENT_MARKS[task.scheduling.code]
    : null;

const accept = (task, step, extra = "") =>
  `crewplane agents accept --agent ${step.coordinator} --task ${task.id} --commit HEAD${extra} --text ${quote("What you checked")}`;

function acceptCommands(task, step) {
  const { commit, integrationBase: base } = step;
  if (base !== null && !isSha(base)) return null;
  const show = {
    label: "See the change",
    command: `git diff ${step.base}...${commit}`,
  };
  const extra = base
    ? `${step.strategy === "squash" ? " --strategy squash" : ""} --integration-base ${base}`
    : "";
  const last = { label: "Accept it", command: accept(task, step, extra) };
  if (step.how === "merged") return [show, last];
  if (step.how === "ff")
    return [
      show,
      { label: "Merge it", command: `git merge --ff-only ${commit}` },
      last,
    ];
  if (step.how === "squash" && base)
    return [
      show,
      {
        label: "Merge it as one commit",
        command: `git merge --squash ${commit}`,
      },
      {
        label: "Commit it with your own message",
        command: `git commit -m ${quote(`${task.id}: what changed`)}`,
      },
      last,
    ];
  if (step.how === "rework" && plain(task.owner))
    return [
      show,
      ...(task.owner === step.coordinator
        ? []
        : [
            {
              label: "Ask its owner to bring it up to date",
              command: `crewplane agents send --agent ${step.coordinator} --to ${task.owner} --kind request --task ${task.id} --commit ${commit} --text ${quote("Rebase this on the current main checkout, resolve the conflicts and submit it again")}`,
            },
          ]),
    ];
  return [show];
}
const HOW = {
  merged: "Its commits are in the main checkout already; accept them.",
  ff: "",
  squash:
    "The main checkout has moved on since, in other files, so it goes in as one new commit.",
  rework:
    "It cannot be accepted as it is: the main checkout has changed the same files since.",
  rewritten:
    "Its changes are in the main checkout already, in other commits. Accept them with --strategy rebase or squash and --integration-base, the commit before they were added.",
  unknown:
    "Crewplane cannot tell how it fits into the main checkout. It accepts only a linear history without merge commits.",
};

/**
 * The next step of a task, or null: `{ title, text, note, commands, reviews }`.
 * `reviews` are the review requests and answers to link to.
 */
export function nextStep(task, step) {
  if (!step || !plain(task?.id) || !plain(step.coordinator)) return null;
  const { coordinator } = step;
  if (step.kind === "assign") {
    if (!plain(step.owner)) return null;
    if (step.overlapsWith)
      return {
        title: "What happens next",
        text: `This task is not assigned. It changes the same files as ${step.overlapsWith}; assign it when that is accepted.`,
        note: null,
        commands: [],
        reviews: [],
      };
    if (step.busyWith)
      return {
        title: "What happens next",
        text: `This task is not assigned. Its card names ${step.owner}, which still has ${step.busyWith}; assign this one when that is accepted.`,
        note: null,
        commands: [],
        reviews: [],
      };
    const prose = String(task.dependencies ?? "");
    return {
      title: "What happens next",
      text:
        step.turn === "coordinator"
          ? `This task is not assigned. ${coordinator} is told about new cards when it runs and can assign it. To do it yourself:`
          : "Nobody works on this task until it is assigned. Run this in the project's terminal:",
      note:
        prose && !prose.startsWith("None listed")
          ? `Check its dependencies first: ${prose}`
          : null,
      commands: [
        {
          label: "Assign it",
          command: `crewplane agents assign --agent ${coordinator} --task ${task.id} --owner ${step.owner} --ref HEAD --text ${quote(ASSIGNABLE)}`,
        },
      ],
      reviews: [],
    };
  }
  if (step.kind !== "accept" || !isSha(step.base) || !isSha(step.commit))
    return null;
  const commands = acceptCommands(task, step);
  if (!commands) return null;
  return {
    title: "What happens next",
    text: `${step.waiting.length ? "A review is still open. " : ""}${coordinator} must look at ${shortHash(step.commit)}, merge it into the main checkout and accept it; Crewplane never merges by itself. To do it yourself, run these in the project's main checkout, with nothing uncommitted there.`,
    note: (Object.hasOwn(HOW, step.how) ? HOW[step.how] : "") || null,
    commands,
    reviews: [
      ...step.waiting.map((r) => ({
        id: r.id,
        text: `Waits for the review of ${r.reviewer}`,
      })),
      ...(step.answered
        ? [
            {
              id: step.answered.id,
              text: `Read the last review, by ${step.answered.reviewer}`,
              at: step.answered.at,
            },
          ]
        : []),
    ],
  };
}

/**
 * One Overview row for the tasks that wait for the operator to assign them, or
 * null. A coordinator that is about to do it is no reason to ask for help.
 */
export function unassignedRow(data) {
  const ids = Object.entries(data?.taskSteps ?? {})
    .filter(
      ([, step]) =>
        step.kind === "assign" &&
        step.turn === "operator" &&
        !step.busyWith &&
        !step.overlapsWith,
    )
    .map(([id]) => id);
  if (!ids.length) return null;
  const [first] = ids;
  const rest = ids.length - 1;
  return {
    task: first,
    count: ids.length,
    title: `${first}${rest ? ` and ${rest} more ${rest === 1 ? "task" : "tasks"}` : ""} ${rest ? "are" : "is"} not assigned`,
    note: "Agents may work on it, but nobody was given it. The task shows the command.",
  };
}
