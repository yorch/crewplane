import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config, State } from "../../contracts.ts";
import { checkControlDirectory, controlDirectory } from "../../control.ts";
import { normalizeConfig, normalizeState } from "./headless.ts";
import { readJsonStrict } from "./sanitize.ts";

/** Which files do not exist yet, as opposed to existing but being unreadable. */
export interface MissingFiles {
  state: boolean;
  config: boolean;
}
async function readNormalized<T>(
  path: string,
  normalize: (value: unknown) => T | null,
): Promise<{ value: T | null; missing: boolean }> {
  try {
    const raw = await readJsonStrict(path);
    // `null` is also what a file holding a bare JSON null reads as: broken, not missing.
    return {
      value: normalize(raw),
      missing: raw === null && !existsSync(path),
    };
  } catch {
    return { value: null, missing: false };
  }
}
/**
 * Persisted supervisor state and installed configuration, read-only from the
 * private control directory. Anything unreadable, unsafe or oversized is null;
 * `missing` tells a file that was never written apart from those.
 */
export async function readRuntime(root: string): Promise<{
  state: State | null;
  config: Config | null;
  missing: MissingFiles;
}> {
  const control = controlDirectory(root);
  try {
    checkControlDirectory(control);
  } catch {
    return {
      state: null,
      config: null,
      missing: { state: false, config: false },
    };
  }
  const [state, config] = await Promise.all([
    readNormalized(join(control, "state.json"), normalizeState),
    readNormalized(join(control, "config.json"), normalizeConfig),
  ]);
  return {
    state: state.value,
    config: config.value,
    missing: { state: state.missing, config: config.missing },
  };
}
