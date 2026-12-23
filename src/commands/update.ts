import pkg from "../../package.json" with { type: "json" };
import { runUpdate } from "../update.ts";
import { flags, output } from "./shared.ts";

/** `update`: works outside a project, so it takes the arguments alone. */
export async function updateCommand(rest: string[]) {
  const set = flags(rest, ["--check", "--auto", "--force"]);
  if (set.has("--check") && set.has("--auto"))
    throw new Error("--check and --auto are mutually exclusive");
  if (set.has("--auto")) {
    await runUpdate({ current: pkg.version, auto: true }).catch(() => {});
    return;
  }
  try {
    return output(
      await runUpdate({
        current: pkg.version,
        checkOnly: set.has("--check"),
        ...(set.has("--force") ? { safeToReplace: async () => true } : {}),
      }),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Update failed";
    console.error(`crewplane: ${reason}`);
    output({
      version: 1,
      status: "failed",
      current: pkg.version,
      checkedAt: new Date().toISOString(),
      reason,
    });
    process.exitCode = 1;
    return;
  }
}
