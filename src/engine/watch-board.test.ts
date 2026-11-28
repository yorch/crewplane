import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  atSecond,
  type Fixture,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "../../tests/support/message-fixture.ts";
import { discoverProject } from "../project.ts";
import { poll } from "./watch.ts";

// `crewplane watch` is a command-line reader with no event cap: it must see the
// whole board, not the bounded window the dashboard snapshot carries. The
// expected results are computed here from the records written, independently
// of the code under test (and equal what the unbounded read produced before
// the snapshot was bounded).
const settings = {
  intervalSeconds: 30,
  staleMinutes: 20,
  unansweredMinutes: 5,
};
const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map(removeTree));
}, 120000);

const question = (n: number, over: Partial<Fixture> = {}): Fixture => ({
  id: randomUUID(),
  at: atSecond(n),
  from: "mate",
  to: "captain",
  kind: "question",
  task: null,
  replyTo: null,
  text: `open ${n}`,
  ...over,
});

it("alerts for every open question on a 1,201 open board, and flags only really new messages", async () => {
  const root = makeProject("crewplane-watchboard-");
  roots.push(root);
  const dir = join(discoverProject(root).store, "messages");
  mkdirSync(dir, { recursive: true });
  const opens = Array.from({ length: 1201 }, (_, n) => question(n));
  const filler = Array.from({ length: 700 }, (_, n) =>
    question(2000 + n, { kind: "update", text: "filler" }),
  );
  await writeMessageFiles(dir, [...opens, ...filler]);
  const monitor = join(discoverProject(root).store, "monitor");
  // 10 days later: every open question is overdue.
  const now = new Date(Date.parse("2026-01-11T00:00:00Z"));

  const first = await poll(root, monitor, settings, now);
  const keys = first.observation.alerts
    .filter((alert) => alert.key.startsWith("message:"))
    .map((alert) => alert.key);
  expect(new Set(keys)).toEqual(new Set(opens.map((m) => `message:${m.id}`)));
  expect(keys).toHaveLength(1201);
  expect(first.observation.unansweredCount).toBe(1201);
  expect(first.observation.messageCount).toBe(1901);
  expect(first.observation.messageIds).toHaveLength(1901);
  expect(
    first.observation.alerts.every((a) => a.kind === "overdue-answer"),
  ).toBe(true);

  // Answer five of the NEWEST open questions and post one new message: the
  // oldest open ones must not be reported as new when the window slides.
  const answers = opens
    .slice(-5)
    .map((m, i) =>
      question(5000 + i, { kind: "answer", replyTo: m.id, text: "ok" }),
    );
  const fresh = question(6000, { kind: "update", text: "brand new" });
  await writeMessageFiles(dir, [...answers, fresh]);
  const later = await poll(
    root,
    monitor,
    settings,
    new Date(now.getTime() + 60000),
  );
  expect(later.observation.unansweredCount).toBe(1196);
  expect(
    later.observation.alerts.filter((a) => a.key.startsWith("message:")),
  ).toHaveLength(1196);
  const events = (await readdir(join(monitor, "events"))).sort();
  const newest = JSON.parse(
    await readFile(join(monitor, "events", events.at(-1) ?? ""), "utf8"),
  );
  expect(new Set(newest.newMessageIds)).toEqual(
    new Set([...answers.map((m) => m.id), fresh.id]),
  );
}, 120000);

it("reports a malformed open question like any other: the monitor reads the raw board, so nothing is silently dropped", async () => {
  const root = makeProject("crewplane-watchinvalid-");
  roots.push(root);
  const dir = join(discoverProject(root).store, "messages");
  mkdirSync(dir, { recursive: true });
  const good = question(1);
  const bad = question(2, { at: "" });
  await writeMessageFiles(dir, [good, bad]);
  const monitor = join(discoverProject(root).store, "monitor");
  const result = await poll(
    root,
    monitor,
    settings,
    new Date(Date.parse("2026-01-11T00:00:00Z")),
  );
  expect(result.observation.unansweredCount).toBe(2);
  expect(result.observation.messageCount).toBe(2);
  expect(
    result.observation.alerts
      .filter((a) => a.key.startsWith("message:"))
      .map((a) => a.key)
      .sort(),
  ).toEqual([`message:${good.id}`, `message:${bad.id}`].sort());
});
