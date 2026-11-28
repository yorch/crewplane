import { expect, it } from "vitest";
import {
  createKeyParser,
  parseKeys,
  reduceSelect,
  renderSelect,
  rowsFor,
  type SelectKey,
} from "./select.ts";
import { makeStyle, plainStyle, stripAnsi } from "./style.ts";

const at = (index: number, count = 4) => ({ index, count });
const press = (index: number, key: SelectKey, count = 4) =>
  reduceSelect(at(index, count), key);

it("up and down move one option and clamp at the ends without wrapping", () => {
  expect(press(2, { kind: "up" })).toEqual({ state: at(1), done: null });
  expect(press(0, { kind: "up" })).toEqual({ state: at(0), done: null });
  expect(press(1, { kind: "down" })).toEqual({ state: at(2), done: null });
  expect(press(3, { kind: "down" })).toEqual({ state: at(3), done: null });
});

it("home and end jump to the first and last option", () => {
  expect(press(2, { kind: "home" }).state.index).toBe(0);
  expect(press(1, { kind: "end" }).state.index).toBe(3);
});

it("digits jump to that option; zero and out-of-range digits are ignored", () => {
  expect(press(0, { kind: "digit", value: 4 })).toEqual({
    state: at(3),
    done: null,
  });
  expect(press(2, { kind: "digit", value: 1 }).state.index).toBe(0);
  expect(press(2, { kind: "digit", value: 0 }).state.index).toBe(2);
  expect(press(2, { kind: "digit", value: 5 }).state.index).toBe(2);
  expect(press(0, { kind: "digit", value: 9 }, 3).state.index).toBe(0);
});

it("enter confirms and abort cancels without moving", () => {
  expect(press(2, { kind: "enter" })).toEqual({
    state: at(2),
    done: "confirm",
  });
  expect(press(2, { kind: "abort" })).toEqual({
    state: at(2),
    done: "abort",
  });
});

it("parses arrows, application-mode arrows, home/end, vi keys, digits, enter and Ctrl+C/D", () => {
  expect(parseKeys("\u001b[A\u001b[B\u001bOA\u001bOB")).toEqual([
    { kind: "up" },
    { kind: "down" },
    { kind: "up" },
    { kind: "down" },
  ]);
  expect(parseKeys("\u001b[H\u001b[F\u001b[1~\u001b[4~")).toEqual([
    { kind: "home" },
    { kind: "end" },
    { kind: "home" },
    { kind: "end" },
  ]);
  expect(parseKeys("kj4\r\n\u0003\u0004")).toEqual([
    { kind: "up" },
    { kind: "down" },
    { kind: "digit", value: 4 },
    { kind: "enter" }, // CRLF is one Enter
    { kind: "abort" },
    { kind: "abort" },
  ]);
});

it("drops unknown keys and unknown escape sequences", () => {
  expect(parseKeys("x\u001b[C\u001b[5~ \u001b")).toEqual([]);
  expect(parseKeys("\u001b[3;5~j")).toEqual([{ kind: "down" }]);
});

const options = [
  { label: "codex", hint: "all codex" },
  { label: "claude" },
  { label: "mixed", hint: "mix" },
];

it("marks the current option with '> ' and the default with (default) when plain", () => {
  expect(renderSelect(plainStyle, "Template:", options, 2, 1)).toEqual([
    "Template:",
    "  1) codex            all codex",
    "> 2) claude",
    "  3) mixed (default)  mix",
  ]);
});

it("highlights with colour instead of a prefix when colour is on", () => {
  const lines = renderSelect(makeStyle(true), "Q:", options, 2, 0);
  expect(lines[1]).toBe(
    `  \u001b[1m\u001b[36m1) codex\u001b[39m\u001b[22m${" ".repeat(12)}\u001b[2mall codex\u001b[22m`,
  );
  expect(lines[1]?.startsWith(">")).toBe(false);
  expect(stripAnsi(lines[3] as string)).toBe("  3) mixed (default)  mix");
});

it("counts wrapped terminal rows", () => {
  expect(rowsFor(["abc", "", "x".repeat(25)], 10)).toBe(1 + 1 + 3);
  expect(rowsFor([`\u001b[1m${"x".repeat(10)}\u001b[22m`], 10)).toBe(1);
});

it("reassembles escape sequences split across reads", () => {
  const parser = createKeyParser();
  expect(parser.push("\u001b[")).toEqual([]);
  expect(parser.pending()).toBe(true);
  expect(parser.push("4~")).toEqual([{ kind: "end" }]);
  expect(parser.pending()).toBe(false);
  expect(parser.push("\u001b")).toEqual([]);
  expect(parser.push("[")).toEqual([]);
  expect(parser.push("A")).toEqual([{ kind: "up" }]);
  expect(parser.push("\u001bO")).toEqual([]);
  expect(parser.push("B")).toEqual([{ kind: "down" }]);
  expect(parser.push("\u001b[1;")).toEqual([]);
  expect(parser.push("5A")).toEqual([]);
});

it("ignores modifier sequences and bracketed paste markers instead of reading digits", () => {
  expect(parseKeys("\u001b[1;5A")).toEqual([]);
  expect(parseKeys("\u001b[200~")).toEqual([]);
  expect(parseKeys("\u001b[201~")).toEqual([]);
  expect(parseKeys("\u001b[200~2\u001b[201~")).toEqual([
    { kind: "digit", value: 2 },
  ]);
});

it("a flushed lone ESC is dropped and does not corrupt the next keys", () => {
  const parser = createKeyParser();
  parser.push("\u001b");
  parser.flush();
  expect(parser.pending()).toBe(false);
  expect(parser.push("4~")).toEqual([{ kind: "digit", value: 4 }]);
});

it("an LF right after a CR, even in another chunk, is not a second Enter", () => {
  const parser = createKeyParser();
  expect(parser.push("\r", 1000)).toEqual([{ kind: "enter" }]);
  expect(parser.push("\n", 1010)).toEqual([]);
  // A lone LF, or one long after the CR, still counts.
  expect(parser.push("\n", 1020)).toEqual([{ kind: "enter" }]);
  expect(parser.push("\r", 2000)).toEqual([{ kind: "enter" }]);
  expect(parser.push("\n", 2500)).toEqual([{ kind: "enter" }]);
  expect(parseKeys("\r\n")).toEqual([{ kind: "enter" }]);
});
