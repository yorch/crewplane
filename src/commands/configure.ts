import { join, resolve } from "node:path";
import { roleNotice } from "../doctor-config.ts";
import { standaloneBinary } from "../environment.ts";
import { runSetup, terminalIO } from "../setup/command.ts";
import { loadPrior } from "../setup/epochs.ts";
import {
  type InstallTarget,
  installConfig,
  stoppedProblem,
} from "../setup/install.ts";
import { makeStyle, shouldColor } from "../setup/style.ts";
import { type Invocation, options, output, readInput } from "./shared.ts";

const installTarget = ({
  root,
  policy,
  store,
  directory,
  identity,
}: Invocation): InstallTarget => ({ root, policy, store, directory, identity });

export async function configureCommand(invocation: Invocation) {
  const { policy, requested, rest } = invocation;
  const opts = options(rest, ["--file"]);
  if (!opts["--file"]) throw new Error("configure requires --file PATH");
  const text = await readInput(resolve(requested, opts["--file"]));
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Configuration file is not valid JSON");
  }
  if (!value?.binary && !value?.binaries && value?.config && value?.mode)
    throw new Error(
      "This file is a setup report, not a configuration. Run setup again with --out FILE to write the configuration, then run configure --file FILE",
    );
  if (!value?.binary && !value?.binaries)
    throw new Error(
      'Configuration needs "binary" or "binaries": the absolute path of each harness CLI (see docs/USAGE.md "Configure explicit execution")',
    );
  const config = await installConfig(value, installTarget(invocation));
  const roles = roleNotice(policy, config.lanes);
  if (roles) console.error(`crewplane: warning: ${roles}`);
  return output({
    configured: true,
    started: false,
    agents: Object.keys(config.lanes),
  });
}

export async function setupCommand(invocation: Invocation) {
  const { controlDir, directory, policy, requested, rest, root, store } =
    invocation;
  const setupStyle = makeStyle(shouldColor(process.stderr, process.env));
  const report = await runSetup(rest, {
    requested,
    root,
    policy,
    env: process.env,
    tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    options,
    install: (value) =>
      installConfig(value, installTarget(invocation), { requireStopped: true }),
    stopped: () => stoppedProblem(directory),
    prior: () => loadPrior(directory),
    protectedPaths: [
      directory,
      controlDir,
      store,
      join(root, ".crewplane-state"),
      join(root, ".crewplane-local"),
    ],
    makeIO: () =>
      terminalIO(process.stdin, process.stderr, {
        style: setupStyle,
        // Typed menus: operator escape hatch, or stderr is not a terminal.
        plain:
          process.env.CREWPLANE_SETUP_PLAIN === "1" || !process.stderr.isTTY,
      }),
    style: setupStyle,
    // Before the closing text, so the next steps end the transcript.
    print: output,
    installDirectory: directory,
    standalone: standaloneBinary(),
  });
  for (const problem of report.problems)
    console.error(
      `crewplane: ${problem.code}${problem.lane ? ` (${problem.lane})` : ""}: ${problem.message}`,
    );
  // Interactive runs already showed every note in the transcript.
  if (report.mode === "non-interactive")
    for (const note of report.notes) console.error(`crewplane: note: ${note}`);
  if (report.problems.length) process.exitCode = 2;
  return report.mode === "interactive" ? undefined : output(report);
}
