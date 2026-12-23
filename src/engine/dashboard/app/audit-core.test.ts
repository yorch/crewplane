import { expect, it } from "vitest";
import {
  answerText,
  distinct,
  emptyLog,
  entryLinks,
  explainReason,
  FETCH,
  filterEntries,
  HISTORY_MIN,
  isDecision,
  KEEP,
  laneChoices,
  logPath,
  logWasReset,
  mergeLog,
  mergeOlder,
  missingDecision,
  needsAttention,
  olderPath,
  outcomeCounts,
  outcomeInfo,
  retentionNote,
  scopeLabel,
  seqPath,
  seqStanding,
} from "./audit-core.js";

const entry = (seq: number, extra: Record<string, unknown> = {}) => ({
  id: null,
  seq,
  at: "2026-11-01T10:00:00.000Z",
  issuer: "cli",
  action: "pause",
  scope: "lane",
  target: "builder",
  lane: "builder",
  task: null,
  run: null,
  outcome: "applied",
  reason: "HELD",
  ...extra,
});

it("labels every outcome with tone and text, and flags the ones needing attention", () => {
  expect(outcomeInfo("applied")).toMatchObject({
    label: "Applied",
    tone: "success",
  });
  expect(outcomeInfo("noop").label).toBe("No change");
  expect(outcomeInfo("refused").tone).toBe("danger");
  expect(outcomeInfo("stale").tone).toBe("warning");
  expect(outcomeInfo("invalid").label).toBe("Not applied");
  expect(outcomeInfo("<img onerror=x>")).toMatchObject({
    label: "Unknown",
    tone: "unknown",
  });
  expect(["applied", "noop"].some((o) => needsAttention({ outcome: o }))).toBe(
    false,
  );
  for (const o of ["refused", "stale", "invalid", "weird"])
    expect(needsAttention({ outcome: o })).toBe(true);
});

it("explains the reason codes the supervisor and the dashboard record", () => {
  for (const code of [
    "STALE_REVISION",
    "STALE_GENERATION",
    "STALE_RUN",
    "CLI_ONLY",
    "LEGACY_LAYOUT",
    "UNKNOWN_AGENT",
    "PIN_REQUIRED",
    "INVALID_CONTROL",
    "STOP_WINS",
    "ROLLOUT",
    "CLEANUP_UNVERIFIED",
    "LIVE_OWNERSHIP",
  ])
    expect(
      explainReason({ reason: code, outcome: "refused" }),
      code,
    ).toMatchObject({ code, known: true });
  expect(explainReason({ reason: "STALE_REVISION" }).text).toMatch(
    /agent changed/,
  );
  // HELD reads differently when it was not applied.
  expect(explainReason({ reason: "HELD", outcome: "applied" }).text).toMatch(
    /now on hold/,
  );
  expect(explainReason({ reason: "HELD", outcome: "refused" }).text).toMatch(
    /resume it first/,
  );
});

it("shows unknown or hostile codes raw, never as a known explanation", () => {
  const hostile = explainReason({ reason: "<img src=x onerror=alert(1)>" });
  expect(hostile.known).toBe(false);
  expect(hostile.code).toBe("<img src=x onerror=alert(1)>");
  expect(hostile.text).toMatch(/not one the dashboard knows/);
  const other = explainReason({ reason: "SOMETHING_NEW" });
  expect(other).toMatchObject({ code: "SOMETHING_NEW", known: false });
  expect(explainReason({ reason: null }).text).toMatch(/No reason code/);
  // Prototype keys are not codes.
  expect(explainReason({ reason: "constructor" }).known).toBe(false);
  expect(explainReason({ reason: "__PROTO__" }).known).toBe(false);
});

it("scopes entries and links to them", () => {
  expect(scopeLabel("instance")).toBe("Whole supervisor");
  expect(scopeLabel("nope")).toBe("Not recorded");
  expect(entryLinks(entry(1))).toEqual([
    { view: "agents", params: { agent: "builder" } },
  ]);
  expect(
    entryLinks(entry(2, { scope: "task", lane: null, task: "CP-1" })),
  ).toEqual([{ view: "tasks", params: { task: "CP-1" } }]);
  expect(entryLinks(entry(3, { scope: "run", lane: null, run: "r1" }))).toEqual(
    [{ view: "runs", params: { run: "r1" } }],
  );
  expect(entryLinks(entry(4, { scope: "instance", lane: null }))).toEqual([]);
});

it("merges pages ascending, without duplicates, and replaces on a fresh read", () => {
  const first = mergeLog(
    emptyLog(),
    {
      available: true,
      entries: [entry(2), entry(1)],
      latestSeq: 2,
      retainedFrom: 1,
      retained: 2,
      nextAfter: 2,
    },
    { replace: true },
  );
  expect(first.entries.map((e: { seq: number }) => e.seq)).toEqual([1, 2]);
  expect(first.cursor).toBe(2);
  const next = mergeLog(
    first,
    {
      available: true,
      entries: [entry(2, { outcome: "stale" }), entry(3)],
      latestSeq: 3,
      retainedFrom: 1,
      retained: 3,
      nextAfter: 3,
    },
    { replace: false },
  );
  expect(next.entries.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3]);
  expect(next.entries[1]?.outcome).toBe("stale");
  expect(next.cursor).toBe(3);
  const replaced = mergeLog(
    next,
    { available: true, entries: [entry(9)], latestSeq: 9 },
    { replace: true },
  );
  expect(replaced.entries.map((e: { seq: number }) => e.seq)).toEqual([9]);
});

it("ignores malformed entries and bounds the list", () => {
  const bad = mergeLog(
    emptyLog(),
    {
      available: true,
      entries: [null, 5, { seq: "x" }, { seq: -1 }, entry(1)],
    },
    { replace: true },
  );
  expect(bad.entries).toHaveLength(1);
  const many = mergeLog(
    emptyLog(),
    {
      available: true,
      entries: Array.from({ length: KEEP + 50 }, (_, i) => entry(i + 1)),
    },
    { replace: true },
  );
  expect(many.entries).toHaveLength(KEEP);
  expect(many.entries[0]?.seq).toBe(51);
  const unavailable = mergeLog(
    emptyLog(),
    { available: false, entries: [] },
    {
      replace: true,
    },
  );
  expect(unavailable.available).toBe(false);
  expect(mergeLog(emptyLog(), null, { replace: true }).entries).toEqual([]);
});

it("builds the follow path and detects a reset log", () => {
  expect(logPath(emptyLog())).toBe("/api/control-log?limit=200");
  const model = { ...emptyLog(), cursor: 7 };
  expect(logPath(model)).toBe("/api/control-log?after=7&limit=200");
  expect(logWasReset(model, { latestSeq: 3 })).toBe(true);
  expect(logWasReset(model, { latestSeq: 7 })).toBe(false);
  expect(logWasReset(emptyLog(), { latestSeq: 0 })).toBe(false);
  expect(logWasReset(model, {})).toBe(false);
});

const uid = (n: number, epoch = "a") =>
  `${epoch.repeat(8)}-0000-0000-0000-${n.toString(16).padStart(12, "0")}`;
const held = (seqs: number[], epoch = "a") =>
  mergeLog(
    emptyLog(),
    {
      available: true,
      entries: seqs.map((n) => entry(n, { id: uid(n, epoch) })),
      latestSeq: seqs.at(-1),
      retainedFrom: seqs[0],
    },
    { replace: true },
  );

it("keeps exactly what the supervisor still retains, so counts and details agree", () => {
  expect(KEEP).toBe(2000);
  expect(FETCH).toBe(200);
  const first = held(Array.from({ length: 200 }, (_, i) => i + 1));
  expect(first.entries).toHaveLength(200);
  // Ten newer commands arrive; the supervisor now retains 11..210.
  const next = mergeLog(
    first,
    {
      available: true,
      entries: Array.from({ length: 10 }, (_, i) => entry(201 + i)),
      latestSeq: 210,
      retainedFrom: 11,
      nextAfter: 210,
    },
    { replace: false },
  );
  expect(next.entries).toHaveLength(200);
  expect(next.entries[0]?.seq).toBe(11);
  expect(next.retainedFrom).toBe(11);
  // Entries the server dropped for another reason than the cap go too.
  const pruned = mergeLog(
    first,
    { available: true, entries: [], latestSeq: 200, retainedFrom: 150 },
    { replace: false },
  );
  expect(pruned.entries[0]?.seq).toBe(150);
});

it("reads again from the start when the log is no longer the one that was read", () => {
  const model = held([1, 2, 3, 4, 5]);
  // Behaving log: newer entries, same ids at the cursor and at the oldest.
  expect(
    logWasReset(model, {
      latestSeq: 6,
      retainedFrom: 1,
      retainedFromId: uid(1),
      afterId: uid(5),
    }),
  ).toBe(false);
  // Pruned from the front within reach of the cursor is not a reset.
  expect(
    logWasReset(held([3, 4, 5]), {
      latestSeq: 6,
      retainedFrom: 4,
      retainedFromId: uid(4),
      afterId: uid(5),
    }),
  ).toBe(false);
  // A gap: what lay between the cursor and the oldest retained was lost unseen.
  expect(logWasReset(model, { latestSeq: 30, retainedFrom: 20 })).toBe(true);
  // Older entries than anything held means another log.
  expect(
    logWasReset(held([10, 11, 12]), { latestSeq: 12, retainedFrom: 3 }),
  ).toBe(true);
  // Reset and grown past the cursor: sequences look plausible, ids do not.
  expect(
    logWasReset(model, {
      latestSeq: 8,
      retainedFrom: 1,
      retainedFromId: uid(1, "b"),
      afterId: uid(5, "b"),
    }),
  ).toBe(true);
  expect(
    logWasReset(model, { latestSeq: 8, retainedFrom: 1, afterId: uid(5, "b") }),
  ).toBe(true);
  // Entries without ids cannot disagree.
  expect(
    logWasReset(model, {
      latestSeq: 6,
      retainedFrom: 1,
      afterId: null,
    }),
  ).toBe(false);
});

it("filters by outcome, issuer and lane, newest first", () => {
  const all = [
    entry(1),
    entry(2, {
      outcome: "stale",
      reason: "STALE_REVISION",
      issuer: "dashboard",
    }),
    entry(3, { lane: "worker", target: "worker", outcome: "refused" }),
    entry(4, { scope: "run", lane: null, target: "run-1", outcome: "applied" }),
  ];
  expect(filterEntries(all).map((e: { seq: number }) => e.seq)).toEqual([
    4, 3, 2, 1,
  ]);
  expect(
    filterEntries(all, { outcome: "stale" }).map((e: { seq: number }) => e.seq),
  ).toEqual([2]);
  expect(
    filterEntries(all, { issuer: "dashboard" }).map(
      (e: { seq: number }) => e.seq,
    ),
  ).toEqual([2]);
  expect(
    filterEntries(all, { lane: "worker" }).map((e: { seq: number }) => e.seq),
  ).toEqual([3]);
  expect(
    filterEntries(all, { lane: "builder", outcome: "applied" }).map(
      (e: { seq: number }) => e.seq,
    ),
  ).toEqual([1]);
  expect(filterEntries(all, { lane: "nobody" })).toEqual([]);
  expect(distinct(all, "issuer")).toEqual(["cli", "dashboard"]);
  expect(laneChoices(all)).toEqual(["builder", "worker"]);
});

it("counts outcomes and attention items, keeping unknown outcomes visible", () => {
  const counts = outcomeCounts([
    entry(1),
    entry(2, { outcome: "stale" }),
    entry(3, { outcome: "refused" }),
    entry(4, { outcome: "mystery" }),
  ]);
  expect(counts).toMatchObject({
    applied: 1,
    stale: 1,
    refused: 1,
    unknown: 1,
    attention: 3,
  });
});

it("says plainly that the log is bounded and when it is unavailable", () => {
  expect(
    retentionNote({ available: false, entries: [], retainedFrom: null }),
  ).toMatch(/could not be read/);
  expect(retentionNote({ available: true, entries: [] })).toBeNull();
  expect(
    retentionNote({ available: true, entries: [entry(5)], retainedFrom: 5 }),
  ).toMatch(
    /at least 2,000 commands.*; entries before #5 are no longer retained/,
  );
  expect(
    retentionNote({ available: true, entries: [entry(1)], retainedFrom: 1 }),
  ).toMatch(/not a complete history/);
});

const seqList = (model: { entries: Array<{ seq: number }> }) =>
  model.entries.map((e) => e.seq);
const run = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const answer = (from: number, to: number, extra: object = {}) => ({
  available: true,
  entries: run(from, to).map((n) => entry(n, { id: uid(n) })),
  latestSeq: to,
  retainedFrom: 1,
  nextAfter: to,
  ...extra,
});

it("knows when older commands exist and builds the older page path", () => {
  const model = mergeLog(emptyLog(), answer(301, 500), { replace: true });
  expect(model).toMatchObject({
    hasOlder: true,
    capped: false,
    retainedFrom: 1,
  });
  expect(olderPath(model)).toBe("/api/control-log?before=301&limit=200");
  // Everything retained is held: nothing older, no path.
  const all = mergeLog(emptyLog(), answer(1, 5), { replace: true });
  expect(all.hasOlder).toBe(false);
  expect(olderPath(all)).toBeNull();
  expect(olderPath(emptyLog())).toBeNull();
});

it("pages older commands in front, contiguously, never past the memory bound", () => {
  let model = mergeLog(emptyLog(), answer(1801, 2000), { replace: true });
  expect(model.hasOlder).toBe(true);
  model = mergeOlder(model, answer(1601, 1800));
  expect(seqList(model)).toEqual(run(1601, 2000));
  expect(model.retainedFrom).toBe(1);
  // Repeated and newer entries in an older answer are ignored.
  model = mergeOlder(model, answer(1500, 1700));
  expect(seqList(model)).toEqual(run(1500, 2000));
  // A page that would overflow the bound takes only what fits, nearest first.
  let big = mergeLog(emptyLog(), answer(5901, 6000), { replace: true });
  for (let page = 0; page < 12; page++) {
    const oldest = big.entries[0]?.seq ?? 0;
    big = mergeOlder(big, answer(oldest - 200, oldest - 1));
  }
  expect(big.entries).toHaveLength(KEEP);
  expect(seqList(big)).toEqual(run(4001, 6000));
  expect(big.capped).toBe(true);
  expect(olderPath(big)).toBeNull();
  // An older answer with nothing older stops offering more, whatever the span says.
  const exhausted = mergeOlder(model, {
    available: true,
    entries: [],
    retainedFrom: 1,
  });
  expect(exhausted).toMatchObject({ exhausted: true, hasOlder: false });
  expect(olderPath(exhausted)).toBeNull();
  // Malformed entries in an older answer are dropped.
  expect(
    seqList(
      mergeOlder(mergeLog(emptyLog(), answer(5, 6), { replace: true }), {
        entries: [null, 3, { seq: "x" }, entry(4)],
      }),
    ),
  ).toEqual([4, 5, 6]);
});

it("holds at most KEEP when following newer commands, and can load the dropped ones again", () => {
  let model = mergeLog(emptyLog(), answer(1, 2000), { replace: true });
  expect(model.capped).toBe(true);
  model = mergeLog(model, answer(2001, 2010, { retainedFrom: 1 }), {
    replace: false,
  });
  expect(model.entries).toHaveLength(KEEP);
  expect(seqList(model)[0]).toBe(11);
  expect(model.hasOlder).toBe(true);
  expect(model.exhausted).toBe(false);
});

it("does not take older history for a reset, but still catches a reset or a gap", () => {
  const model = mergeLog(emptyLog(), answer(301, 500), { replace: true });
  // Same log: history reaches back before everything held. Expected, not a reset.
  expect(
    logWasReset(model, {
      latestSeq: 501,
      retainedFrom: 1,
      retainedFromId: uid(1),
      afterId: uid(500),
    }),
  ).toBe(false);
  // Restarted and grown past the cursor: the cursor's id differs.
  expect(
    logWasReset(model, {
      latestSeq: 600,
      retainedFrom: 1,
      retainedFromId: uid(1, "b"),
      afterId: uid(500, "b"),
    }),
  ).toBe(true);
  // Behind the cursor, and a gap before the oldest retained entry.
  expect(logWasReset(model, { latestSeq: 40, retainedFrom: 1 })).toBe(true);
  expect(logWasReset(model, { latestSeq: 900, retainedFrom: 700 })).toBe(true);
  // Everything retained was held and now something older exists: another log.
  const whole = mergeLog(emptyLog(), answer(10, 12, { retainedFrom: 10 }), {
    replace: true,
  });
  expect(whole.hasOlder).toBe(false);
  expect(logWasReset(whole, { latestSeq: 12, retainedFrom: 3 })).toBe(true);
});

it("places a deep-linked command: held, looked up, truly gone or not recorded", () => {
  const model = mergeLog(emptyLog(), answer(301, 500, { retainedFrom: 100 }), {
    replace: true,
  });
  expect(seqStanding(model, 400)).toBe("held");
  // Older than what is loaded but retained: fetch it on its own.
  expect(seqStanding(model, 150)).toBe("lookup");
  expect(seqStanding(model, 100)).toBe("lookup");
  // Below the oldest the server retains: truly gone.
  expect(seqStanding(model, 99)).toBe("gone");
  expect(seqStanding(model, 0)).toBe("gone");
  // Past the newest: not recorded (yet).
  expect(seqStanding(model, 501)).toBe("unrecorded");
  // A hole inside the held run is not there either.
  const hole = mergeLog(
    emptyLog(),
    {
      available: true,
      entries: [entry(1), entry(3)],
      latestSeq: 3,
      retainedFrom: 1,
    },
    { replace: true },
  );
  expect(seqStanding(hole, 2)).toBe("gone");
  // Everything older is held: nothing to look up.
  expect(
    seqStanding(
      mergeLog(emptyLog(), answer(5, 9, { retainedFrom: 5 }), {
        replace: true,
      }),
      3,
    ),
  ).toBe("gone");
  expect(seqStanding(null, 3)).toBe("unknown");
  expect(seqStanding(model, Number.NaN)).toBe("unknown");
  expect(seqStanding(emptyLog(), 3)).toBe("unknown");
  expect(seqPath(37)).toBe("/api/control-log?before=38&limit=1");
  expect(seqPath(-1)).toBeNull();
  expect(seqPath(1_000_000_000)).toBeNull();
  expect(seqPath(Number.NaN)).toBeNull();
});

it("tells the operator about history failures, an unreadable history and the memory bound", () => {
  const base = { available: true, entries: [entry(5)], retainedFrom: 5 };
  expect(HISTORY_MIN).toBe(2000);
  expect(
    retentionNote({ ...base, history: { failures: 2, readable: true } }),
  ).toMatch(/could not be updated 2 times since the supervisor started/);
  expect(
    retentionNote({ ...base, history: { failures: 1, readable: true } }),
  ).toMatch(/1 time since/);
  expect(
    retentionNote({ ...base, history: { failures: 0, readable: false } }),
  ).toMatch(/could not be read safely/);
  expect(retentionNote({ ...base, capped: true })).toMatch(
    /Showing the newest 2,000 commands; older ones are not loaded/,
  );
  expect(retentionNote(base)).not.toMatch(/200 commands/);
});

const ids = (a: number, b: number) =>
  Array.from({ length: b - a + 1 }, (_, i) =>
    entry(a + i, { id: `id${a + i}` }),
  );
const transient = {
  available: true,
  entries: [],
  latestSeq: 1000,
  retainedFrom: null,
  retainedFromId: null,
  afterId: "id1000",
  nextAfter: 1000,
  hasOlder: false,
  history: { readable: false, unknown: true, failures: null, skipped: null },
};

it("a transient history fault neither trims what is loaded nor causes a false reset, and recovery is seamless", () => {
  let model = mergeLog(
    emptyLog(),
    {
      available: true,
      entries: ids(801, 1000),
      latestSeq: 1000,
      retainedFrom: 1,
      retainedFromId: "id1",
      nextAfter: 1000,
    },
    { replace: true },
  );
  model = mergeOlder(model, { entries: ids(601, 800), retainedFrom: 1 });
  expect(model.entries[0]?.seq).toBe(601);
  expect(model.hasOlder).toBe(true);
  // The old server answer for a transient fault (window first as retainedFrom)
  // would have meant a reset; the unknown flag, or readable:false, must not.
  for (const body of [
    transient,
    {
      ...transient,
      retainedFrom: 801,
      retainedFromId: "id801",
      history: { readable: false },
    },
  ]) {
    expect(logWasReset(model, body)).toBe(false);
    const merged = mergeLog(model, body, { replace: false });
    expect(merged.entries[0]?.seq).toBe(601);
    expect(merged.entries.length).toBe(400);
    expect(merged.hasOlder).toBe(true);
    expect(merged.retainedFrom).toBe(1);
    expect(retentionNote(merged)).toMatch(
      body === transient
        ? /temporarily unreadable/
        : /could not be read safely/,
    );
  }
  const during = mergeLog(model, transient, { replace: false });
  // An empty older page while unreadable does not exhaust the history.
  const older = mergeOlder(during, { ...transient, entries: [] });
  expect(older.exhausted).toBe(false);
  expect(older.hasOlder).toBe(true);
  // Recovery: the same log again, no reset, nothing lost.
  const ok = {
    available: true,
    entries: [],
    latestSeq: 1000,
    retainedFrom: 1,
    retainedFromId: "id1",
    afterId: "id1000",
    nextAfter: 1000,
    history: { readable: true, unknown: false, failures: null, skipped: null },
  };
  expect(logWasReset(during, ok)).toBe(false);
  const recovered = mergeLog(during, ok, { replace: false });
  expect(recovered.entries.length).toBe(400);
  expect(recovered.hasOlder).toBe(true);
  expect(retentionNote(recovered)).not.toMatch(/temporarily unreadable/);
  // A real restart is still caught while the history is unreadable (latest behind the cursor).
  expect(logWasReset(during, { ...transient, latestSeq: 3 })).toBe(true);
});

it("mentions skipped entries and an unknown-versus-unsafe history", () => {
  const base = { available: true, entries: [entry(5)], retainedFrom: 5 };
  expect(
    retentionNote({
      ...base,
      history: { readable: true, unknown: false, failures: null, skipped: 2 },
    }),
  ).toMatch(/2 commands were too long to record/);
  expect(
    retentionNote({
      ...base,
      history: {
        readable: false,
        unknown: false,
        failures: null,
        skipped: null,
      },
    }),
  ).toMatch(/could not be read safely/);
});

it("finds decisions by agent, names the answer and explains a missing record", () => {
  const decision = {
    ...{ seq: 2, action: "resolve", scope: "task", target: "T1" },
    ...{ outcome: "applied", lane: "builder", task: "T1" },
  };
  const older = { ...decision, seq: 1, lane: null };
  expect(
    filterEntries([older, decision], { lane: "builder" }).map(
      (e: { seq: number }) => e.seq,
    ),
  ).toEqual([2]);
  expect(isDecision(decision)).toBe(true);
  expect(isDecision({ ...decision, outcome: "stale" })).toBe(false);
  expect(isDecision({ ...decision, action: "nudge" })).toBe(false);
  expect(answerText({ answer: "deny", reason: "DENIED" })).toBe("Denied");
  expect(answerText({ answer: "approve", reason: "APPROVED" })).toBe(
    "Approved",
  );
  expect(answerText({ answer: "approve", reason: "FINDINGS_TAKEN_OVER" })).toBe(
    "Findings taken over",
  );
  const model = mergeLog(
    emptyLog(),
    { available: true, entries: [older], decisions: { limit: 7, failures: 2 } },
    { replace: true },
  );
  expect(missingDecision("absent", decision, model)).toContain("newest 7");
  expect(missingDecision("absent", decision, model)).not.toContain("older");
  expect(missingDecision("absent", older, model)).toContain("older Crewplane");
  expect(missingDecision("unreadable", decision, model)).toContain(
    "could not be read safely",
  );
  expect(retentionNote(model)).toContain(
    "The decision history could not be updated 2 times",
  );
});
