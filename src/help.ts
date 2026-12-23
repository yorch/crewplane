/**
 * Operator-facing command grammar. The control forms printed here are normative:
 * `help.test.ts` asserts every one of them is accepted by `control()`.
 */
export const help = `Crewplane — local orchestration for coding agents

Usage: crewplane [--project PATH] COMMAND
  init                         Create project policy and private file store
  pin --confirm true           Point the project's version pin at this release
  doctor                       Diagnose config and harness binaries (exit 2 on problems)
  configure --file PATH        Validate and install an explicit supervisor config
  setup                        Guided setup wizard (needs a terminal; prints, never installs by default)
  setup --non-interactive true --template codex|claude|opencode|mixed
        [--binary PATH] [--claude-binary PATH] [--opencode-binary PATH] [--pi-binary PATH]
        [--model ID] [--reviewer-model ID] [--reviewer-harness opencode|pi] [--pi-model PROVIDER/MODEL]
        --tasks ID,ID [--implementers ID,ID] [--confirm-stopped true]
        [--claude-permission-mode MODE] [--claude-mcp strict|inherit]
        [--claude-setting-sources user,project,local] [--max-cost-usd N]
        [--max-parallel N] [--interval-seconds N] [--max-run-minutes N] [--max-runs-per-hour N]
        [--out PATH] [--install true]
                               Generate a runtime config; --out writes a new 0600 file,
                               --install true installs it like configure
  agents COMMAND [OPTIONS]     Task and message coordination; see crewplane agents help
  task list                    Show durable tasks and messages
  agent list                   Show configured agents and observed process state
  start                        Run the supervisor in the foreground
  status                       Show persisted supervisor state (never starts it)
  pause|resume --lane ID       Hold/release one lane without stopping it
  pause|resume --all true      Set/lift the instance-wide hold without stopping;
                               agents held with --lane stay held until
                               resume --lane
  nudge --lane ID --text TEXT  Prompt a lane without starting a new run
  retry --lane ID [--text TEXT]
                               Requeue one lane after a failure pause
  retry --lane ID --confirm-cleanup true --text NOTE
                               Acknowledge inspected unverified descendants
  retry --lane ID --task ID --new-session true --text NOTE
                               Start a fresh native session for one task
  resolve --lane ID [--task ID] --pause UUID (--approve true|--deny true) --text NOTE
                               Record an operator decision for a decision pause.
                               The question and NOTE are kept in a private file on
                               this computer (dashboard, Control log): no secrets
                               No-tools (Pi) reviews: approve takes the findings
                               over and ends the review, deny runs it once more
  cancel --lane ID --run RUN   Terminate one live run
  cancel --all true            Terminate every live run
  stop [--cancel-active true]  Request intentional stop and drain
  rollout                      Request an authorized drain; no automatic restart
  dashboard [--port PORT] [--controls true]
                               Serve the dashboard on loopback (default 4310); read-only
                               unless --controls true enables token-guarded controls
  evidence list [--task ID]     List bounded screenshot/video evidence runs
  evidence create --input FILE  Start a run from a metadata JSON file
  evidence append --run ID --input FILE --file PATH
                               Add one artifact and its metadata to a run
                               --input takes route (alias, not a URL), scenario (initial,
                               interaction, pending, error, success, responsive, finding,
                               recheck), step (0-999), browser (chromium, chrome), viewport
                               ({width,height}), mime (image/png, image/jpeg, image/webp,
                               video/webm), outcome (captured, finding, recheck),
                               findingIds (array) and recheckOf (artifact ID or null)
  evidence manifest --run ID    Show one run and its artifacts
  monitor [--once|--status] [--interval SECONDS] [--stale-minutes N]
        [--unanswered-minutes N]
                               Observe task progress and unanswered messages
  watchdog start|once|status    Independent notice-only health observer
  migrate [--dry-run | --accept-config DIGEST | --discard-legacy [--ignore-pid PID] | --rebind]
                               Move legacy in-store supervisor state to the private control directory
  recover [--confirm true] [--ignore-pid PID]
                               Go on after state.json was damaged (every agent is held), or
                               disown a PID you checked is not an agent
  update [--check] [--force]   Replace this release binary with the latest one
  --help | --version

Control verbs also accept --wait N (1-60) to await the supervisor outcome, and
--expect-rev N, --expect-run RUN or --expect-session ID to pin the observed
state a widening verb must match. Boolean flags take an explicit true; the
forms above are the accepted grammar, not shorthand. --wait exits 0 when
applied or nothing to do, 2 when refused or invalid, 3 when stale (at once if no
supervisor is running, except for pause) and 124 when still undecided.

Git and configured harnesses are external dependencies. No automatic merge,
provider login, budget increase, legacy-state adoption or service activation.

Release builds check for updates at most once a day and replace themselves
only after SHA-256 and executable verification; the new version runs on the
next invocation. Automatic updates never run during long-lived commands or
while any supervisor is live. Disable with CREWPLANE_NO_AUTO_UPDATE=1 or
CREWPLANE_UPDATE=off; see docs/USAGE.md for the remaining update settings.
`;

export const controlVerbs = [
  "pause",
  "resume",
  "retry",
  "nudge",
  "stop",
  "rollout",
  "resolve",
  "cancel",
];
const paragraph = (start: string) => {
  const from = help.indexOf(start);
  return help.slice(from, help.indexOf("\n\n", from));
};
/** One command's forms, cut from `help` so the two cannot drift; null if unknown. */
export function commandHelp(command: string): string | null {
  const commands = help.slice(
    help.indexOf("  init"),
    help.indexOf("  --help | --version"),
  );
  // An entry is a line indented by two spaces plus its deeper continuations.
  const entries = commands
    .split(/\n(?= {2}\S)/)
    .filter((entry) =>
      /^ {2}(\S+)/.exec(entry)?.[1]?.split("|").includes(command),
    );
  if (!entries.length) return null;
  const notes = controlVerbs.includes(command)
    ? `\n\n${paragraph("Control verbs also accept")}`
    : "";
  return `Usage: crewplane [--project PATH] ${command}\n${entries.join("\n").trimEnd()}${notes}`;
}
