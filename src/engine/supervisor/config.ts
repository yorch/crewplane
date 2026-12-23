import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Config } from "../../contracts.ts";
import {
  coordinatorOf,
  reviewersOf,
  validId,
  validTaskId,
} from "../../project.ts";
import {
  harnessCapabilities,
  harnessName,
  laneKeys,
  validateHarness,
} from "../harness.ts";

export function validateConfig(
  value: Config,
  options: { checkBinary?: boolean } = {},
) {
  const checkBinary = options.checkBinary !== false;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("The configuration must be one JSON object");
  if (value.version !== 1) throw new Error('Configuration needs "version": 1');
  if (!isAbsolute(value.root) || (checkBinary && !isAbsolute(value.binary)))
    throw new Error(
      "Configuration requires an absolute CLI binary and repository root",
    );
  if (checkBinary && !existsSync(value.binary))
    throw new Error(
      `The configured agent CLI does not exist: ${JSON.stringify(value.binary)}. Install it there, or run crewplane setup to choose another`,
    );
  if (
    !value.confirmedStoppedAt ||
    !Number.isFinite(Date.parse(value.confirmedStoppedAt))
  )
    throw new Error(
      'Confirm old harnesses stopped before enabling replacements: end every earlier agent and supervisor, then add "confirmedStoppedAt" with the current ISO time (such as "2026-01-31T09:00:00Z") to the configuration, or run crewplane setup with --confirm-stopped true',
    );
  if (
    !Array.isArray(value.allowedTasks) ||
    value.allowedTasks.some((id) => !validTaskId(id))
  )
    throw new Error("Explicit valid allowedTasks required");
  for (const [name, n, max] of [
    ["maxParallel", value.maxParallel, 4],
    ["intervalSeconds", value.intervalSeconds, 60],
    ["maxRunMinutes", value.maxRunMinutes, 60],
    ["maxRunsPerHour", value.maxRunsPerHour, 60],
  ] as const) {
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw new Error(`Invalid ${name}`);
  }
  if (
    !value.lanes ||
    typeof value.lanes !== "object" ||
    Array.isArray(value.lanes) ||
    Object.keys(value.lanes).length > 64
  )
    throw new Error("Invalid agent map");
  if (
    !validId(coordinatorOf(value)) ||
    !Array.isArray(reviewersOf(value)) ||
    !reviewersOf(value).every(validId) ||
    new Set([coordinatorOf(value), ...reviewersOf(value)]).size !==
      reviewersOf(value).length + 1
  )
    throw new Error("Invalid configured roles");
  if (Object.keys(value.lanes).some((lane) => !validId(lane)))
    throw new Error("Unknown lane");
  for (const [laneId, lane] of Object.entries(value.lanes)) {
    if (!lane || typeof lane.enabled !== "boolean")
      throw new Error("Lane enabled must be boolean");
    for (const key of Object.keys(lane))
      if (key !== "enabled" && !laneKeys.has(key))
        throw new Error(`Unknown lane field: ${key}`);
    validateHarness(value, lane, { checkBinary });
    if (
      lane.maxRunsPerHour !== undefined &&
      lane.maxRunsPerHour > value.maxRunsPerHour
    )
      throw new Error(
        `Lane ${laneId} maxRunsPerHour must not exceed the global budget`,
      );
    if (
      lane.maxRunMinutes !== undefined &&
      lane.maxRunMinutes > value.maxRunMinutes
    )
      throw new Error(
        `Lane ${laneId} maxRunMinutes must not exceed the global budget`,
      );
    if (
      harnessCapabilities[harnessName(lane)].nativeTools === "disabled" &&
      (laneId === coordinatorOf(value) || !reviewersOf(value).includes(laneId))
    )
      throw new Error("No-tools harnesses are limited to reviewer lanes");
  }
  return value;
}
