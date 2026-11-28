import type {
  EvidenceArtifact,
  EvidenceManifest,
  EvidenceStore,
} from "../evidence/contract.ts";

const kinds: Record<string, { kind: "image" | "video"; extension: string }> = {
  "image/png": { kind: "image", extension: "png" },
  "image/jpeg": { kind: "image", extension: "jpg" },
  "image/webp": { kind: "image", extension: "webp" },
  "video/webm": { kind: "video", extension: "webm" },
};

/**
 * Response headers for stored evidence bytes. The type is an allowlist (the
 * store only accepts these four, verified by magic bytes); anything else is
 * served as an opaque download. `sandbox` plus `default-src 'none'` and
 * `nosniff` mean a hostile artifact opened directly can run no script and
 * cannot be sniffed into HTML in the dashboard's origin.
 */
export function evidenceArtifactHeaders(
  mime: string,
  artifactId: string,
  bytes: number,
) {
  const known = Object.hasOwn(kinds, mime) ? kinds[mime] : undefined;
  return {
    "Content-Type": known ? mime : "application/octet-stream",
    "Content-Length": String(bytes),
    "Content-Disposition": `${known ? "inline" : "attachment"}; filename="${artifactId}.${known?.extension ?? "bin"}"`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}

export const evidenceListDefaultLimit = 100;
export const evidenceListMaxLimit = 200;

const flat = (m: EvidenceManifest, a: EvidenceArtifact) => ({
  id: a.artifactId,
  kind: kinds[a.mime]?.kind ?? null,
  mime: a.mime,
  size: a.bytes,
  createdAt: a.capturedAt,
  task: m.task,
  run: m.runId,
  lane: m.lane,
  testedCommit: m.testedCommit,
  sha256: a.sha256,
  route: a.route,
  scenario: a.scenario,
  step: a.step,
  browser: a.browser,
  viewport: a.viewport,
  outcome: a.outcome,
  findingIds: a.findingIds,
  recheckOf: a.recheckOf,
  url: `/api/evidence/artifacts/${a.artifactId}`,
});

/**
 * Flat, gallery-ready artifact metadata (no content), newest run first,
 * paged by the last artifact id returned.
 */
export function evidenceArtifactList(
  runs: EvidenceManifest[],
  options: { limit: number; cursor?: string },
) {
  const all = runs.flatMap((m) => m.artifacts.map((a) => flat(m, a)));
  const start =
    options.cursor === undefined
      ? 0
      : all.findIndex((a) => a.id === options.cursor) + 1;
  if (options.cursor !== undefined && start === 0) return null;
  const page = all.slice(start, start + options.limit);
  return {
    version: 1,
    artifacts: page,
    nextCursor:
      start + options.limit < all.length ? (page.at(-1)?.id ?? null) : null,
    retentionLimited: runs.some((m) => m.truncated),
  };
}

/** The count route reports at most this many artifacts; more is `capped`. */
export const evidenceCountCap = 10_000;
const countPageLimit = 20;
const countMaxPages = 60;
const countTtlMs = 2000;
const countMaxKeys = 64;

export interface EvidenceCount {
  count: number;
  capped: boolean;
}
type CountStore = Pick<EvidenceStore, "list" | "manifest">;

/**
 * Exact artifact counts from manifests alone (no artifact bytes are read),
 * computed with the store's own listing and so always agreeing with what the
 * gallery lists. The store keeps no change signal, so a count is reused for a
 * short TTL (2s) and concurrent requests for one filter share one computation;
 * a failure is never cached. At most 64 filters are remembered.
 */
export function createEvidenceCounter(
  store: CountStore,
  options: { now?: () => number; ttlMs?: number; cap?: number } = {},
) {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? countTtlMs;
  const cap = options.cap ?? evidenceCountCap;
  const cache = new Map<string, { value: EvidenceCount; at: number }>();
  const inflight = new Map<string, Promise<EvidenceCount>>();
  async function compute(task?: string, run?: string): Promise<EvidenceCount> {
    let total = 0;
    if (run !== undefined) {
      const manifest = await store.manifest(run);
      if (manifest && (task === undefined || manifest.task === task))
        total = manifest.artifacts.length;
    } else {
      let cursor: string | undefined;
      let more = false;
      for (let page = 0; page < countMaxPages; page++) {
        const result = await store.list({
          ...(task === undefined ? {} : { task }),
          ...(cursor === undefined ? {} : { cursor }),
          limit: countPageLimit,
        });
        for (const manifest of result.runs) total += manifest.artifacts.length;
        if (total > cap || !result.nextCursor) break;
        cursor = result.nextCursor;
        // The page limit ends the walk while runs remain: a lower bound.
        more = page === countMaxPages - 1;
      }
      if (more && total <= cap) return { count: total, capped: true };
    }
    return total > cap
      ? { count: cap, capped: true }
      : { count: total, capped: false };
  }
  return async (filter: { task?: string; run?: string }) => {
    const key = `${filter.task ?? ""}|${filter.run ?? ""}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return { ...hit.value };
    let pending = inflight.get(key);
    if (!pending) {
      pending = compute(filter.task, filter.run)
        .then((value) => {
          if (cache.size >= countMaxKeys && !cache.has(key))
            cache.delete(cache.keys().next().value as string);
          cache.set(key, { value, at: now() });
          return value;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    return { ...(await pending) };
  };
}
