/** Pure key handling and rendering for the wizard's arrow-key menus. */
import { type Style, stripAnsi } from "./style.ts";

export interface SelectOption {
  label: string;
  /** Dim explanation shown after the label. */
  hint?: string;
}

export type SelectKey =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "digit"; value: number }
  | { kind: "enter" }
  | { kind: "abort" };

export interface SelectState {
  /** Zero-based highlighted option. */
  index: number;
  count: number;
}

export type SelectStep =
  | { state: SelectState; done: null }
  | { state: SelectState; done: "confirm" | "abort" };

/**
 * One key applied to the menu. Up/down CLAMP at the ends (no wrap): holding an
 * arrow stops at the first or last option instead of silently looping to the
 * other end. A digit 1-9 jumps to that option and is ignored when it is zero
 * or beyond the option count. Enter confirms the highlighted option; Ctrl+C
 * and Ctrl+D abort.
 */
export function reduceSelect(state: SelectState, key: SelectKey): SelectStep {
  const at = (index: number): SelectStep => ({
    state: { ...state, index },
    done: null,
  });
  switch (key.kind) {
    case "up":
      return at(Math.max(0, state.index - 1));
    case "down":
      return at(Math.min(state.count - 1, state.index + 1));
    case "home":
      return at(0);
    case "end":
      return at(state.count - 1);
    case "digit":
      return key.value >= 1 && key.value <= state.count
        ? at(key.value - 1)
        : at(state.index);
    case "enter":
      return { state, done: "confirm" };
    case "abort":
      return { state, done: "abort" };
  }
}

const ESC = String.fromCharCode(27);
const token = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|O[@-~])|[\\s\\S]`,
  "g",
);
const sequenceKeys: Record<string, SelectKey> = {
  "[A": { kind: "up" },
  OA: { kind: "up" },
  "[B": { kind: "down" },
  OB: { kind: "down" },
  "[H": { kind: "home" },
  OH: { kind: "home" },
  "[1~": { kind: "home" },
  "[7~": { kind: "home" },
  "[F": { kind: "end" },
  OF: { kind: "end" },
  "[4~": { kind: "end" },
  "[8~": { kind: "end" },
};

/** Splits one raw input chunk into known keys; everything else is dropped. */
export function parseKeys(chunk: string): SelectKey[] {
  const keys: SelectKey[] = [];
  for (const part of chunk.match(token) ?? []) {
    if (part.startsWith(ESC)) {
      const key = sequenceKeys[part.slice(1)];
      if (key) keys.push(key);
    } else if (part === "\r" || part === "\n") keys.push({ kind: "enter" });
    else if (part === "\u0003" || part === "\u0004")
      keys.push({ kind: "abort" });
    else if (part === "k") keys.push({ kind: "up" });
    else if (part === "j") keys.push({ kind: "down" });
    else if (part >= "0" && part <= "9")
      keys.push({ kind: "digit", value: Number(part) });
  }
  return keys;
}

/** Menu lines (question first); the current option is marked by "> " or colour. */
export function renderSelect(
  style: Style,
  question: string,
  options: readonly SelectOption[],
  defaultIndex: number,
  current: number,
): string[] {
  const names = options.map(
    (option, i) =>
      `${i + 1}) ${option.label}${i === defaultIndex ? " (default)" : ""}`,
  );
  const width = Math.max(...names.map((name) => name.length));
  const lines = [question];
  for (const [i, option] of options.entries()) {
    const name = names[i] as string;
    const hint = option.hint
      ? `${" ".repeat(width - name.length + 2)}${style.dim(option.hint)}`
      : "";
    if (i === current) {
      const shown = style.color ? style.bold(style.accent(name)) : name;
      lines.push(`${style.color ? "  " : "> "}${shown}${hint}`);
    } else {
      const shown =
        i === defaultIndex
          ? name.replace(" (default)", ` ${style.accent("(default)")}`)
          : name;
      lines.push(`  ${shown}${hint}`);
    }
  }
  return lines;
}

/** Physical terminal rows `lines` occupy at the given width. */
export function rowsFor(lines: readonly string[], columns: number): number {
  const width = Math.max(1, columns);
  return lines.reduce(
    (sum, line) => sum + Math.max(1, Math.ceil(stripAnsi(line).length / width)),
    0,
  );
}
