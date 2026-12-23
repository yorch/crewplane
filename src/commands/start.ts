import { notAllowedNotice } from "../engine/scheduling.ts";
import { serve, validateConfig } from "../engine/supervisor.ts";
import { standaloneBinary } from "../environment.ts";
import { ignoresHangup } from "../liveness.ts";
import { printablePath } from "../project.ts";
import { applyPolicyRoles } from "../setup/install.ts";
import { type Invocation, notAllowedTasks, readConfig } from "./shared.ts";

export async function startCommand(invocation: Invocation) {
  const { directory, gitCommon, policy, rest, root, store } = invocation;
  if (!standaloneBinary())
    throw new Error(
      "Build and use dist/crewplane start so agents can invoke the same executable",
    );
  if (rest.length) throw new Error("start takes no options");
  const stored = await readConfig(directory);
  if (stored.root !== root)
    throw new Error("Configuration belongs to another project");
  // Roles come from committed policy, exactly as `configure` derives them.
  const config = validateConfig(applyPolicyRoles(stored, policy));
  process.env.CREWPLANE_EXECUTABLE = process.execPath;
  const controller = new AbortController();
  // Stay handled until the drain finishes: a repeated signal must not fall
  // back to the default action and kill the supervisor mid-drain. A closed
  // terminal (SIGHUP) stops it too, or its agents would run on without
  // limits; under `nohup` it stays ignored. Afterwards every write to that
  // terminal fails: `console` drops those silently, stream writes would not.
  const stopSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  if (!(await ignoresHangup())) stopSignals.push("SIGHUP");
  for (const signal of stopSignals)
    process.on(signal, () => {
      if (controller.signal.aborted) return;
      console.error(
        `crewplane: ${signal} received; draining and stopping (further signals are ignored)`,
      );
      controller.abort();
    });
  const excluded = await notAllowedTasks(root, directory);
  await serve(config, directory, controller.signal, {
    store,
    gitCommon,
    // stderr only: stdout stays machine-readable.
    onStarted: () => {
      const enabled = Object.entries(config.lanes)
        .filter(([, lane]) => lane.enabled)
        .map(([id]) => id);
      console.error(
        [
          `crewplane: supervisor running (PID ${process.pid})`,
          `  control directory: ${printablePath(directory)}`,
          `  enabled agents: ${enabled.join(", ") || "none"}`,
          `  allowed tasks: ${config.allowedTasks.join(", ") || "none"}`,
          ...(excluded.length
            ? [`  warning: ${notAllowedNotice(excluded)}`]
            : []),
          "  Ctrl+C or `crewplane stop` drains and stops; `crewplane status` and `crewplane dashboard` show progress",
        ].join("\n"),
      );
    },
  });
  console.error("crewplane: supervisor stopped");
}
