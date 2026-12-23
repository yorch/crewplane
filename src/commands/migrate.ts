import { rebindControl } from "../control.ts";
import { describeAdoption, migrateControl } from "../migrate.ts";
import { printablePath } from "../project.ts";
import { type Invocation, output } from "./shared.ts";

export async function migrateCommand(invocation: Invocation) {
  const { controlDir, identity, rest, root, store } = invocation;
  let dryRun = false,
    discardLegacy = false,
    rebind = false,
    acceptConfig: string | undefined;
  const ignorePids: number[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run" && !dryRun) dryRun = true;
    else if (arg === "--discard-legacy" && !discardLegacy) discardLegacy = true;
    else if (arg === "--rebind" && !rebind) rebind = true;
    else if (
      arg === "--ignore-pid" &&
      /^[1-9]\d{0,9}$/.test(rest[i + 1] ?? "") &&
      Number(rest[i + 1]) > 1
    ) {
      ignorePids.push(Number(rest[i + 1]));
      i++;
    } else if (
      arg === "--accept-config" &&
      /^[a-f0-9]{64}$/.test(rest[i + 1] ?? "") &&
      acceptConfig === undefined
    ) {
      acceptConfig = rest[i + 1];
      i++;
    } else if (arg === "--accept-config" && acceptConfig === undefined)
      throw new Error(
        "--accept-config needs the 64-hex digest printed by crewplane migrate --dry-run",
      );
    else if (arg === "--ignore-pid")
      throw new Error("--ignore-pid needs a process ID greater than 1");
    else
      throw new Error(
        `Invalid command options: unexpected ${printablePath(String(arg))}`,
      );
  }
  if (
    [discardLegacy, rebind, acceptConfig !== undefined].filter(Boolean).length >
    1
  )
    throw new Error(
      "--discard-legacy, --rebind and --accept-config are mutually exclusive",
    );
  for (const pid of ignorePids)
    console.error(
      `crewplane: treating PID ${pid} as not a supervisor (--ignore-pid)`,
    );
  if (rebind) {
    if (dryRun) throw new Error("--rebind has no dry run");
    return output({
      version: 1,
      status: await rebindControl(store, controlDir, identity),
      to: controlDir,
    });
  }
  const report = await migrateControl({
    store,
    control: controlDir,
    root,
    identity,
    dryRun,
    discardLegacy,
    ignorePids,
    acceptConfig,
  });
  for (const claim of report.ignoredLivenessClaims)
    console.error(`crewplane: ignoring legacy liveness claim: ${claim}`);
  if (dryRun && !discardLegacy && report.from) {
    console.error(
      `crewplane: review everything below; only these canonical files are adopted:\n${describeAdoption(report, { root, store })}`,
    );
    if (Object.keys(report.files).length)
      console.error(
        `crewplane: digest ${report.digest}; adopt exactly this with \`crewplane migrate --accept-config ${report.digest}\``,
      );
  }
  return output(report);
}
