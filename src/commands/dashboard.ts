import { randomUUID } from "node:crypto";
import { createDashboard, newSessionToken } from "../engine/dashboard.ts";
import { printablePath } from "../project.ts";
import { type Invocation, options, output } from "./shared.ts";

export async function dashboardCommand(invocation: Invocation) {
  const { rest, root } = invocation;
  // Bare `--controls` is unambiguous, so it means true.
  const bare = rest.findIndex(
    (arg, i) => arg === "--controls" && (rest[i + 1] ?? "--").startsWith("--"),
  );
  if (bare >= 0) rest.splice(bare + 1, 0, "true");
  const opts = options(rest, ["--port", "--controls"]);
  if (!["true", "false"].includes(opts["--controls"] ?? "false"))
    throw new Error(
      `--controls takes true or false (got ${printablePath(String(opts["--controls"]))})`,
    );
  const rawPort = opts["--port"] ?? "4310";
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1024 || port > 65535)
    throw new Error("Invalid port");
  const controls =
    opts["--controls"] === "true" ? { token: randomUUID() } : undefined;
  const session = { token: newSessionToken() };
  const server = createDashboard(root, {
    session,
    ...(controls ? { controls } : {}),
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  output(
    `Crewplane dashboard: http://127.0.0.1:${port}/#token=${session.token}${
      controls
        ? `\nControls enabled: POST /api/control from an exact Origin with both headers (both are required):\n  x-crewplane-token: ${controls.token}\n  x-crewplane-session: ${session.token}\nControls URL (operator access; treat like a password): http://127.0.0.1:${port}/#token=${session.token}&controls=${controls.token}`
        : ""
    }`,
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => server.close());
}
