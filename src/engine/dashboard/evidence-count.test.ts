import { expect, it } from "vitest";
import type { EvidenceManifest } from "../evidence/contract.ts";
import { createEvidenceCounter, evidenceCountCap } from "./evidence-view.ts";

const run = (task: string, n: number, id: string): EvidenceManifest =>
  ({
    task,
    runId: `qa_${id.repeat(32)}`,
    artifacts: Array.from({ length: n }, () => ({})),
  }) as unknown as EvidenceManifest;
/** A store with only the two read methods the counter may use (never `read`). */
function fakeStore(runs: EvidenceManifest[], pageSize = 2) {
  const calls = { list: 0, manifest: 0 };
  return {
    calls,
    store: {
      async list(options: { task?: string; cursor?: string } = {}) {
        calls.list += 1;
        const matching = runs.filter(
          (m) => !options.task || m.task === options.task,
        );
        const start = options.cursor
          ? matching.findIndex((m) => m.runId === options.cursor) + 1
          : 0;
        const page = matching.slice(start, start + pageSize);
        return {
          runs: page,
          nextCursor:
            start + pageSize < matching.length
              ? (page.at(-1)?.runId ?? null)
              : null,
          retentionLimited: false,
        };
      },
      async manifest(id: string) {
        calls.manifest += 1;
        return runs.find((m) => m.runId === id) ?? null;
      },
    },
  };
}

it("counts exactly across pages, per task and per run", async () => {
  const runs = [
    run("A", 3, "a"),
    run("B", 5, "b"),
    run("A", 7, "c"),
    run("C", 0, "d"),
  ];
  const { store } = fakeStore(runs);
  const count = createEvidenceCounter(store);
  expect(await count({})).toEqual({ count: 15, capped: false });
  expect(await count({ task: "A" })).toEqual({ count: 10, capped: false });
  expect(await count({ task: "C" })).toEqual({ count: 0, capped: false });
  expect(await count({ task: "Z" })).toEqual({ count: 0, capped: false });
  expect(await count({ run: runs[1]?.runId as string })).toEqual({
    count: 5,
    capped: false,
  });
  expect(await count({ run: runs[1]?.runId as string, task: "A" })).toEqual({
    count: 0,
    capped: false,
  });
  expect(await count({ run: `qa_${"9".repeat(32)}` })).toEqual({
    count: 0,
    capped: false,
  });
});

it("reports the bound only when the count goes over it", async () => {
  expect(evidenceCountCap).toBe(10_000);
  const exact = fakeStore([run("A", 6, "a"), run("A", 4, "b")]);
  expect(await createEvidenceCounter(exact.store, { cap: 10 })({})).toEqual({
    count: 10,
    capped: false,
  });
  const over = fakeStore([
    run("A", 6, "a"),
    run("A", 5, "b"),
    run("A", 9, "c"),
  ]);
  expect(await createEvidenceCounter(over.store, { cap: 10 })({})).toEqual({
    count: 10,
    capped: true,
  });
  // It stops reading pages once the answer is known.
  expect(over.calls.list).toBe(1);
});

it("reuses an answer for the TTL, shares concurrent requests and never caches a failure", async () => {
  let clock = 0;
  const runs = [run("A", 3, "a")];
  const { store, calls } = fakeStore(runs);
  const count = createEvidenceCounter(store, { now: () => clock, ttlMs: 2000 });
  const [one, two] = await Promise.all([
    count({ task: "A" }),
    count({ task: "A" }),
  ]);
  expect(one).toEqual(two);
  expect(calls.list).toBe(1);
  runs.push(run("A", 4, "b"));
  clock = 1999;
  expect((await count({ task: "A" })).count).toBe(3);
  clock = 2001;
  expect((await count({ task: "A" })).count).toBe(7);
  // A mutation of a returned value does not poison the cache.
  const first = await count({ task: "A" });
  first.count = 999;
  expect((await count({ task: "A" })).count).toBe(7);
  let failing = true;
  const flaky = createEvidenceCounter(
    {
      async list() {
        if (failing) throw new Error("down");
        return {
          runs: [run("A", 2, "a")],
          nextCursor: null,
          retentionLimited: false,
        };
      },
      manifest: async () => null,
    },
    { now: () => clock },
  );
  await expect(flaky({})).rejects.toThrow("down");
  failing = false;
  expect(await flaky({})).toEqual({ count: 2, capped: false });
});

it("remembers a bounded number of filters", async () => {
  const { store, calls } = fakeStore([run("A", 1, "a")]);
  const count = createEvidenceCounter(store, { ttlMs: 60_000 });
  for (let i = 0; i < 200; i++) await count({ task: `T${i}` });
  expect(calls.list).toBe(200);
  await count({ task: "T199" });
  expect(calls.list).toBe(200);
  // The oldest were evicted: asking again recomputes.
  await count({ task: "T0" });
  expect(calls.list).toBe(201);
});

it("reports a lower bound as capped when the page limit ends the walk with runs remaining", async () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      run("A", 1, i.toString(16).padStart(32, "0").slice(-1) + String(i)),
    ).map((m, i) => ({ ...m, runId: `qa_${String(i).padStart(32, "0")}` }));
  // 60 pages hold 60 runs: exact when nothing remains.
  const exact = fakeStore(many(60), 1);
  expect(await createEvidenceCounter(exact.store)({})).toEqual({
    count: 60,
    capped: false,
  });
  // One more run than the walk can reach: the count is only a lower bound.
  const over = fakeStore(many(61), 1);
  expect(await createEvidenceCounter(over.store)({})).toEqual({
    count: 60,
    capped: true,
  });
});
