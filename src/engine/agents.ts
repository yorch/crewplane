import { join } from "node:path";
import { withProcessLock } from "../process-lock.ts";
import { reviewersOf } from "../project.ts";
import { projectAgentPrompt } from "../prompts.ts";
import { type Context, context, prepare, storeInfo } from "./board/context.ts";
import { accept, release } from "./board/integration.ts";
import {
  type Command,
  isCommand,
  type Options,
  options,
  readOnly,
} from "./board/options.ts";
import { assign, publishScope, schedule } from "./board/plan.ts";
import { checkpoint, claim, status } from "./board/progress.ts";
import { findAssignment } from "./board/records.ts";
import { sendMessage } from "./board/send.ts";
import {
  ensure,
  errorCode,
  errorMessage,
  lane,
  oneOf,
  task,
} from "./board/values.ts";
import { board, brief, inbox } from "./board/views.ts";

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

export function main(
  args: ["prompt", ...string[]],
  cwd?: string,
): Promise<string>;
export function main(args?: string[], cwd?: string): Promise<unknown>;
export async function main(
  args = process.argv.slice(2),
  cwd = process.cwd(),
): Promise<unknown> {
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
    isCommand(command),
    `Unknown command: ${command}; run crewplane agents help for the list`,
  );
  const o = options(command, rest);
  const ctx = await context(cwd);
  await prepare(ctx);
  if (oneOf(readOnly, command)) return execute(command, o, ctx);
  try {
    return await withProcessLock(join(ctx.store, "board-mutation.lock"), () =>
      execute(command, o, ctx),
    );
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    throw new Error(
      "Record already exists; inspect board/claim before retrying",
    );
  }
}
async function execute(
  command: Command,
  o: Options,
  ctx: Context,
): Promise<object> {
  switch (command) {
    case "init":
      return storeInfo(ctx);
    case "board":
      return board(ctx);
    case "brief":
      return brief(ctx);
    default:
      return actAsAgent(command, o, ctx);
  }
}
type AgentCommand = Exclude<Command, "init" | "board" | "brief">;
async function actAsAgent(
  command: AgentCommand,
  o: Options,
  ctx: Context,
): Promise<object> {
  const agent = lane(o.agent, `agents ${command} needs --agent ID`);
  // Advisory, like controlState: a child can change its own environment.
  const supervised = process.env.CREWPLANE_HEADLESS_LANE;
  ensure(
    !supervised || agent === supervised || command === "inbox",
    `Supervised agent ${supervised} cannot act as ${agent}`,
  );
  ensure(
    !reviewersOf(ctx.policy).includes(agent) ||
      oneOf(["inbox", "send"], command),
    "Verification roles only read the board and send findings",
  );
  const call = { ctx, o, agent };
  if (command === "inbox") return inbox(call);
  if (command === "send") return sendMessage(call);
  const id = task(o.task, `agents ${command} needs --task ID`);
  const taskCall = { ...call, id };
  switch (command) {
    case "schedule":
      return schedule(taskCall);
    case "scope":
      return publishScope(taskCall);
    case "assign":
      return assign(taskCall);
  }
  const assignment = await findAssignment(ctx, id);
  ensure(assignment, `Task ${id} is not assigned`);
  const assignedCall = { ...taskCall, assignment };
  switch (command) {
    case "claim":
      return claim(assignedCall);
    case "status":
      return status(assignedCall);
    case "checkpoint":
      return checkpoint(assignedCall);
    case "accept":
      return accept(assignedCall);
    case "release":
      return release(assignedCall);
  }
}

if (import.meta.main) {
  try {
    const result = await main();
    console.log(
      typeof result === "string" ? result : JSON.stringify(result, null, 2),
    );
  } catch (error) {
    console.error(`agents: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
