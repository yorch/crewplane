import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { EvidenceCaptureInput } from "./contract.ts";
import { createEvidenceStore } from "./store.ts";

const stats = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: ((...args: Parameters<typeof fs.lstatSync>) => {
      stats.count++;
      return fs.lstatSync(...args);
    }) as typeof fs.lstatSync,
  };
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5ioAAAAASUVORK5CYII=",
  "base64",
);
const capture: EvidenceCaptureInput = {
  route: "synthetic",
  scenario: "initial",
  step: 0,
  browser: "chromium",
  viewport: { width: 390, height: 844 },
  mime: "image/png",
  outcome: "captured",
  findingIds: [],
  recheckOf: null,
};

it("keeps an append at the byte cap linear in the number of artifacts", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "evidence-cost-"));
  try {
    const artifacts = 60;
    const store = await createEvidenceStore(root, {
      maxTotalBytes: png.length * artifacts,
    });
    const run = { task: "P0-20", lane: "F", testedCommit: "a".repeat(40) };
    const old = await store.createRun(run);
    for (let i = 0; i < artifacts / 2; i++)
      await store.append(old.runId, capture, png);
    const current = await store.createRun(run);
    for (let i = 0; i < artifacts / 2; i++)
      await store.append(current.runId, capture, png);
    stats.count = 0;
    await store.append(current.runId, capture, png);
    // Load and trim look at each artifact a few times; the old total was
    // recomputed per artifact (3600 here).
    expect(stats.count).toBeLessThan(artifacts * 12);
    // The oldest run made room, as before.
    expect((await store.list()).runs.map((m) => m.runId)).toEqual([
      current.runId,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
