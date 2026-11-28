import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { terminalIO } from "./command.ts";
import { makeStyle } from "./style.ts";

/** Injected streams stand in for a terminal; prompts and echo go to `output` only. */
const streams = () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const written: string[] = [];
  output.on("data", (chunk) => written.push(String(chunk)));
  return { input, output, text: () => written.join("") };
};

it("reads answers line by line and writes prompts and text to the output stream", async () => {
  const { input, output, text } = streams();
  const io = terminalIO(input, output);
  const first = io.ask("Name? ");
  input.write("alpha\n");
  expect(await first).toBe("alpha");
  const second = io.ask("Again? ");
  input.write("  beta  \n");
  expect(await second).toBe("  beta  ");
  io.write("hello\n");
  expect(text()).toContain("Name? ");
  expect(text()).toContain("Again? ");
  expect(text()).toContain("hello\n");
  io.close?.();
});

it("end of input and Ctrl+C both answer null, including a pending question", async () => {
  const eof = streams();
  const ended = terminalIO(eof.input, eof.output);
  const pending = ended.ask("Q? ");
  eof.input.end();
  expect(await pending).toBeNull();
  // Asking again after the stream closed never hangs.
  expect(await ended.ask("Q2? ")).toBeNull();

  const sig = streams();
  const interrupted = terminalIO(sig.input, sig.output);
  const waiting = interrupted.ask("Q? ");
  sig.input.write("\u0003");
  expect(await waiting).toBeNull();
  expect(await interrupted.ask("Q2? ")).toBeNull();
});

it("close is idempotent and unblocks a pending question", async () => {
  const { input, output } = streams();
  const io = terminalIO(input, output);
  const pending = io.ask("Q? ");
  io.close?.();
  io.close?.();
  expect(await pending).toBeNull();
});

/** A fake TTY: PassThrough with isTTY and a recording setRawMode. */
const tty = () => {
  const base = streams();
  const raw: boolean[] = [];
  const input = Object.assign(base.input, {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      raw.push(mode);
      input.isRaw = mode;
      return input;
    },
  });
  return { ...base, input, raw };
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
const choices = [
  { label: "codex", hint: "all codex" },
  { label: "claude" },
  { label: "mixed" },
  { label: "custom" },
];

it("offers select only on a raw-capable TTY and not when plain is forced", () => {
  const plain = streams();
  expect(terminalIO(plain.input, plain.output).select).toBeUndefined();
  const forced = tty();
  expect(
    terminalIO(forced.input, forced.output, { plain: true }).select,
  ).toBeUndefined();
  expect(terminalIO(forced.input, forced.output).select).toBeTypeOf("function");
});

it("selects with arrows, redraws in place, settles one line, restores raw mode and a later ask works", async () => {
  const { input, output, text, raw } = tty();
  const io = terminalIO(input, output);
  const before = raw.length;
  const picked = io.select?.("Template:", choices, 2);
  await flush();
  input.write("\u001b[B");
  await flush();
  input.write("\r");
  expect(await picked).toBe(3);
  const out = text();
  // Initial draw marks the default (index 2); the redraw clears 5 rows first.
  expect(out).toContain("> 3) mixed (default)");
  expect(out).toContain("\r\u001b[5A\u001b[J");
  expect(out).toContain("> 4) custom");
  expect(out.endsWith("Template: custom\n\u001b[?25h")).toBe(true);
  expect(out).toContain("\u001b[?25l");
  // Raw mode on for the menu, then back to what readline had (raw).
  expect(raw.slice(before)).toEqual([true, true]);
  // No keypress was echoed by readline (arrows would show as ^[[B).
  expect(out).not.toContain("^[");
  // The readline instance still answers questions.
  const answer = io.ask("Name? ");
  input.write("alpha\n");
  expect(await answer).toBe("alpha");
  io.close?.();
  expect(raw.at(-1)).toBe(false);
});

it("digit then Enter selects that option and Enter alone takes the default", async () => {
  const { input, output } = tty();
  const io = terminalIO(input, output);
  const first = io.select?.("Q:", choices, 1);
  await flush();
  input.write("4\r");
  expect(await first).toBe(3);
  const second = io.select?.("Q:", choices, 1);
  await flush();
  input.write("\r");
  expect(await second).toBe(1);
  io.close?.();
});

it("Ctrl+C and Ctrl+D abort with null, restore raw mode and the cursor", async () => {
  for (const key of ["\u0003", "\u0004"]) {
    const { input, output, text, raw } = tty();
    const io = terminalIO(input, output);
    const picked = io.select?.("Q:", choices, 0);
    await flush();
    input.write(key);
    expect(await picked).toBeNull();
    expect(raw.at(-1)).toBe(true); // readline's own state, handed back
    expect(text().endsWith("\u001b[?25h")).toBe(true);
    expect(text()).not.toContain("Q: codex");
    // The terminal is still usable for a following question.
    const answer = io.ask("Next? ");
    input.write("ok\n");
    expect(await answer).toBe("ok");
    io.close?.();
    expect(raw.at(-1)).toBe(false);
  }
});

it("end of input during select answers null", async () => {
  const { input, output } = tty();
  const io = terminalIO(input, output);
  const picked = io.select?.("Q:", choices, 0);
  await flush();
  input.end();
  expect(await picked).toBeNull();
});

it("uses a > prefix without colour and highlights with colour when styled", async () => {
  const plain = tty();
  const plainIO = terminalIO(plain.input, plain.output);
  const one = plainIO.select?.("Q:", choices, 0);
  await flush();
  plain.input.write("\r");
  await one;
  expect(plain.text()).toContain("> 1) codex (default)");
  plainIO.close?.();

  const colored = tty();
  const coloredIO = terminalIO(colored.input, colored.output, {
    style: makeStyle(true),
  });
  const two = coloredIO.select?.("Q:", choices, 0);
  await flush();
  colored.input.write("\r");
  await two;
  expect(colored.text()).toContain("\u001b[1m\u001b[36m1) codex (default)");
  expect(colored.text()).not.toContain("> 1)");
  coloredIO.close?.();
});
