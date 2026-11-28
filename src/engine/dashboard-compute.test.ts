import { mkdirSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import {
  atSecond,
  makeProject,
  removeTree,
  writeMessageFiles,
} from "../../tests/support/message-fixture.ts";
import { discoverProject } from "../project.ts";

// The live compute runs every second or two while a browser is connected: it
// must read the board once and take the store from that read, not discover
// the project and prepare the store again.
const calls: string[][] = [];
vi.mock("./agents.mjs", async (original) => {
  const real = await original<typeof import("./agents.mjs")>();
  return {
    ...real,
    main: (args: string[], ...rest: unknown[]) => {
      calls.push(args);
      return (real.main as (...a: unknown[]) => unknown)(args, ...rest);
    },
  };
});
const { dashboardView } = await import("./dashboard.ts");

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map(removeTree));
});

it("a live compute reads the board once and does no second project discovery", async () => {
  const root = makeProject("crewplane-compute-");
  roots.push(root);
  const dir = `${discoverProject(root).store}/messages`;
  mkdirSync(dir, { recursive: true });
  await writeMessageFiles(dir, [
    {
      id: "00000000-0000-4000-8000-000000000001",
      at: atSecond(1),
      from: "a",
      to: "b",
      kind: "question",
      task: null,
      replyTo: null,
      text: "q",
    },
  ]);
  calls.length = 0;
  const first = await dashboardView(root);
  const second = await dashboardView(root);
  expect(first.messagesTotal).toBe(1);
  expect(second.messagesTotal).toBe(1);
  // Exactly one coordination call per compute: the board read. Before, each
  // compute also called `init` just to learn the store path.
  expect(calls.map((args) => args[0])).toEqual(["board", "board"]);
});
