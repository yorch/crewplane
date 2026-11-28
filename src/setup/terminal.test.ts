import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { type SignalSource, terminalIO } from "./command.ts";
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

const settle = (promise: Promise<unknown>) =>
  Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve("<waiting>"), 60)),
  ]);

it("a CR answered by ask and its LF in a later read do not confirm the next menu", async () => {
  const { input, output } = tty();
  const io = terminalIO(input, output);
  const first = io.ask("Q1? ");
  input.write("x\r");
  expect(await first).toBe("x");
  const picked = io.select?.("Pick:", choices, 1);
  await flush();
  input.write("\n");
  expect(await settle(picked as Promise<unknown>)).toBe("<waiting>");
  input.write("\n"); // a genuine lone LF afterwards is Enter
  expect(await picked).toBe(1);
  io.close?.();
});

it("a CR confirming a menu and its LF in a later read do not answer the next ask", async () => {
  const { input, output } = tty();
  const io = terminalIO(input, output);
  const picked = io.select?.("Pick:", choices, 1);
  await flush();
  input.write("\r");
  expect(await picked).toBe(1);
  const answer = io.ask("Q2? ");
  input.write("\n");
  await flush();
  expect(await settle(answer)).toBe("<waiting>");
  input.write("real\n");
  expect(await answer).toBe("real");
  io.close?.();
});

it("ask to ask still drops a separate LF and keeps a genuine one", async () => {
  const { input, output } = tty();
  const io = terminalIO(input, output);
  const a = io.ask("A? ");
  input.write("x\r");
  await a;
  const b = io.ask("B? ");
  input.write("\n");
  await flush();
  expect(await settle(b)).toBe("<waiting>");
  input.write("y\n");
  expect(await b).toBe("y");
  io.close?.();
});

const fakeProcess = () => {
  const emitter = new EventEmitter();
  const kills: Array<[number, string]> = [];
  return {
    emitter,
    kills,
    proc: {
      pid: 4242,
      on: (e: string, l: Parameters<SignalSource["on"]>[1]) => emitter.on(e, l),
      off: (e: string, l: Parameters<SignalSource["on"]>[1]) =>
        emitter.off(e, l),
      kill: (pid: number, signal: string) => kills.push([pid, signal]),
    },
  };
};

it("SIGTERM, SIGINT and SIGHUP during a menu show the cursor, drop raw mode and re-raise", async () => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const { input, output, text, raw } = tty();
    const { emitter, kills, proc } = fakeProcess();
    const io = terminalIO(input, output, { process: proc });
    void io.select?.("Q:", choices, 0);
    await flush();
    expect(emitter.listenerCount(signal)).toBe(1);
    emitter.emit(signal);
    expect(text().endsWith("\u001b[?25h")).toBe(true);
    expect(raw.at(-1)).toBe(false);
    expect(kills).toEqual([[4242, signal]]);
    // Handlers are gone so the re-raised signal takes its default action.
    expect(emitter.listenerCount(signal)).toBe(0);
    expect(emitter.listenerCount("exit")).toBe(0);
    io.close?.();
  }
});

it("exit during a menu shows the cursor, and finishing removes the handlers", async () => {
  const { input, output, text } = tty();
  const { emitter, proc } = fakeProcess();
  const io = terminalIO(input, output, { process: proc });
  const picked = io.select?.("Q:", choices, 0);
  await flush();
  expect(emitter.listenerCount("exit")).toBe(1);
  emitter.emit("exit");
  expect(text().endsWith("\u001b[?25h")).toBe(true);
  input.write("\r");
  await picked;
  for (const name of ["exit", "SIGINT", "SIGTERM", "SIGHUP"])
    expect(emitter.listenerCount(name)).toBe(0);
  io.close?.();
});

it("a split escape sequence does not become a digit, and a lone ESC is dropped after a timeout", async () => {
  const { input, output } = tty();
  const io = terminalIO(input, output);
  const picked = io.select?.("Q:", choices, 0);
  await flush();
  input.write("\u001b[");
  await flush();
  input.write("4~");
  await flush();
  input.write("\r");
  expect(await picked).toBe(3); // End, not digit 4 then Enter on option 4 by chance
  const second = io.select?.("Q:", choices, 0);
  await flush();
  input.write("\u001b");
  await new Promise((resolve) => setTimeout(resolve, 90));
  input.write("2\r");
  expect(await second).toBe(1); // the ESC did not swallow the digit
  io.close?.();
});

it("a menu as tall as the terminal is not drawn and answers undefined", async () => {
  const { input, output, text, raw } = tty();
  Object.assign(output, { rows: 5, columns: 80 });
  const io = terminalIO(input, output);
  const before = raw.length;
  expect(await io.select?.("Q:", choices, 0)).toBeUndefined();
  expect(text()).toBe("");
  expect(raw.length).toBe(before);
  Object.assign(output, { rows: 6 });
  const fits = io.select?.("Q:", choices, 0);
  await flush();
  input.write("\r");
  expect(await fits).toBe(0);
  io.close?.();
});

it("end of input during a menu leaves raw mode off", async () => {
  const { input, output, raw } = tty();
  const io = terminalIO(input, output);
  const picked = io.select?.("Q:", choices, 0);
  await flush();
  input.end();
  expect(await picked).toBeNull();
  expect(raw.at(-1)).toBe(false);
  expect(input.isRaw).toBe(false);
});

it("an error while drawing rejects the menu after cleanup instead of cancelling", async () => {
  const { input, raw } = tty();
  const written: string[] = [];
  let failDraw = true;
  const output = new PassThrough();
  const realWrite = output.write.bind(output);
  output.write = ((text: string) => {
    written.push(String(text));
    if (failDraw && String(text).includes("1) codex")) throw new Error("boom");
    return realWrite(text);
  }) as typeof output.write;
  const io = terminalIO(input, output);
  await expect(io.select?.("Q:", choices, 0)).rejects.toThrow("boom");
  expect(written.at(-1)).toBe("\u001b[?25h");
  expect(raw.at(-1)).toBe(true);
  failDraw = false;
  // A later redraw failure (inside onData) rejects too and cannot go uncaught.
  const second = io.select?.("Q:", choices, 0);
  await flush();
  failDraw = true;
  input.write("j");
  await expect(second).rejects.toThrow("boom");
  expect(written.at(-1)).toBe("\u001b[?25h");
  io.close?.();
});
