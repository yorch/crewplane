import { join } from "node:path";
import { checkControlDirectory } from "../../control.ts";
import { PRIVATE_STATE_MAX_BYTES, readPrivateFile } from "../../io.ts";
import { faultCodes as faults } from "./policy.ts";

/** A check older than this (two intervals plus slack) no longer describes now. */
const staleAfterMs = 365000;

/** How old a persisted check is; an unreadable timestamp counts as stale. */
export function checkAge(checkedAt: unknown, now: number) {
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt))
    return { stale: true, ageSeconds: null };
  return {
    stale: Math.abs(now - checkedAt) > staleAfterMs,
    ageSeconds: Math.max(0, Math.floor((now - checkedAt) / 1000)),
  };
}

/**
 * The last check as the dashboard shows it. It goes into the snapshot, which is
 * sent again whenever its content changes, so it must not hold a running clock.
 */
export async function watchdogHealth(control: string, now = Date.now()) {
  try {
    checkControlDirectory(control);
    const value: unknown = JSON.parse(
      await readPrivateFile(
        join(control, "watchdog/latest.json"),
        PRIVATE_STATE_MAX_BYTES,
        "Unavailable",
      ),
    );
    const v = value as {
      checkedAt?: unknown;
      nextCheck?: unknown;
      observations?: unknown;
      availableSignals?: unknown;
      codes?: unknown;
      notice?: unknown;
    };
    if (
      !v ||
      typeof v.checkedAt !== "number" ||
      !Number.isFinite(v.checkedAt) ||
      typeof v.nextCheck !== "number" ||
      !Number.isFinite(v.nextCheck) ||
      !Array.isArray(v.observations)
    )
      throw Error("Unavailable");
    const observationCodes = v.observations
      .slice(0, 64)
      .flatMap((entry) =>
        entry &&
        typeof entry === "object" &&
        "code" in entry &&
        typeof entry.code === "string" &&
        faults.has(entry.code)
          ? [entry.code]
          : [],
      );
    const notice =
      v.notice !== null && typeof v.notice === "object"
        ? (v.notice as { codes?: unknown })
        : null;
    const safeCodes = (codes: unknown) =>
      Array.isArray(codes)
        ? codes
            .slice(0, 64)
            .filter(
              (code): code is string =>
                typeof code === "string" && faults.has(code),
            )
        : [];
    // Fault summaries are independent of capped detail observations and notice
    // cooldown. Older persisted checks may contain only notice.codes.
    const codes = [
      ...observationCodes,
      ...safeCodes(v.codes),
      ...safeCodes(notice?.codes),
    ];
    const age = checkAge(v.checkedAt, now);
    return {
      state: age.stale ? "stale" : codes.length ? "alert" : "observing",
      // `codes` of a stale check were true then and may be over.
      stale: age.stale,
      checkedAt: new Date(v.checkedAt).toISOString(),
      nextCheck: new Date(v.nextCheck).toISOString(),
      codes: [...new Set(codes)],
      unavailableSignals: [
        "queue",
        "oldest steering",
        "capacity",
        "operations",
      ].filter(
        (signal) =>
          !Array.isArray(v.availableSignals) ||
          !v.availableSignals.includes(signal),
      ),
      recovery: "disabled",
    };
  } catch {
    return {
      state: "unavailable",
      stale: false,
      checkedAt: null,
      nextCheck: null,
      codes: [] as string[],
      unavailableSignals: [
        "queue",
        "oldest steering",
        "capacity",
        "operations",
      ],
      recovery: "disabled",
    };
  }
}
