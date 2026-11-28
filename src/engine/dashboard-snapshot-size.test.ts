import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  atSecond,
  type Fixture,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "../../tests/support/message-fixture.ts";
import { discoverProject } from "../project.ts";
import { MAX_EVENT_BYTES } from "./dashboard/live.ts";
import { dashboardView } from "./dashboard.ts";

// The snapshot is one SSE event and must stay under MAX_EVENT_BYTES (8 MiB)
// whatever the message text holds. Boards are written straight into the store;
// sizes are measured on the real snapshot.
const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map(removeTree));
}, 120000);

async function measure(
  count: number,
  make: (n: number) => Partial<Fixture>,
  assignment?: string,
) {
  const root = makeProject("crewplane-snapsize-");
  roots.push(root);
  const dir = `${discoverProject(root).store}/messages`;
  mkdirSync(dir, { recursive: true });
  await writeMessageFiles(
    dir,
    Array.from({ length: count }, (_, n) => ({
      id: randomUUID(),
      at: atSecond(n),
      from: "mate",
      to: "captain",
      kind: "update",
      task: null,
      replyTo: null,
      text: "x",
      ...make(n),
      ...(assignment ? { assignmentId: assignment } : {}),
    })),
  );
  const data = await dashboardView(root);
  const bytes = Buffer.byteLength(JSON.stringify(data));
  return { data, bytes };
}
const mib = (bytes: number) => `${(bytes / 1048576).toFixed(2)} MiB`;

describe("snapshot size with large message text", () => {
  it("500 newest messages of 20,000 characters (9.6 MiB before)", async () => {
    const { data, bytes } = await measure(600, () => ({
      text: "y".repeat(20000),
    }));
    console.info(`[measure] 600 x 20,000 chars: ${mib(bytes)}`);
    expect(bytes).toBeLessThan(MAX_EVENT_BYTES / 2);
    expect(data.messages).toHaveLength(500);
    expect(
      data.messages.every((m: { textTruncated?: boolean }) => m.textTruncated),
    ).toBe(true);
    expect(data.messagesShortened).toBe(500);
    expect(data.messagesTotal).toBe(600);
  }, 120000);

  it("500 newest messages of 5,000 control characters (14.4 MiB before)", async () => {
    const { data, bytes } = await measure(600, () => ({
      text: "\u0001".repeat(5000),
    }));
    console.info(`[measure] 600 x 5,000 control chars: ${mib(bytes)}`);
    expect(bytes).toBeLessThan(MAX_EVENT_BYTES / 4);
    expect(data.messages.every((m: { text: string }) => m.text === "")).toBe(
      true,
    );
  }, 120000);

  it("1,000 open questions of 4,000 characters (7.9 MiB before)", async () => {
    const { data, bytes } = await measure(1500, () => ({
      kind: "question",
      text: "q".repeat(4000),
    }));
    console.info(`[measure] 1,500 open x 4,000 chars: ${mib(bytes)}`);
    expect(bytes).toBeLessThan(MAX_EVENT_BYTES * 0.75);
    expect(data.unanswered).toHaveLength(1000);
    expect(data.messageCounts.unanswered).toBe(1500);
    expect(
      data.unanswered.every(
        (m: { textTruncated?: boolean; text: string }) =>
          m.textTruncated === true && m.text.length >= 1000,
      ),
    ).toBe(true);
  }, 120000);

  it("worst case: 1,000 open questions of the full 20,000 characters", async () => {
    const { bytes, data } = await measure(1100, () => ({
      kind: "request",
      text: "r".repeat(32768),
    }));
    console.info(`[measure] 1,100 open x 32,768 chars: ${mib(bytes)}`);
    expect(bytes).toBeLessThan(MAX_EVENT_BYTES);
    expect(data.messageCounts.unanswered).toBe(1100);
  }, 120000);

  it("ordinary boards are carried whole and carry no flag", async () => {
    const { data } = await measure(300, (n) => ({ text: `hello ${n}` }));
    expect(data.messagesShortened).toBe(0);
    expect(
      data.messages.some((m: { textTruncated?: boolean }) => m.textTruncated),
    ).toBe(false);
  }, 60000);
});
