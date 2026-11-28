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
const complete = new RegExp(`^${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|O[@-~])`);
const incomplete = new RegExp(`^${ESC}(?:\\[[0-9;?]*[ -/]*|O)?$`);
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

/** readline's default crlfDelay: an LF this soon after a CR is its pair. */
export const CRLF_WINDOW_MS = 100;

/** Time of the last CR, shared so menus and readline asks see each other's. */
export interface CarriageReturn {
  at: number;
}

export interface KeyParser {
  /** Parses a chunk; an incomplete trailing escape sequence stays buffered. */
  push(chunk: string, now?: number): SelectKey[];
  /** True while a partial escape sequence is buffered. */
  pending(): boolean;
  /** Drops a buffered partial sequence (a lone ESC that never continued). */
  flush(): void;
}

/**
 * Stateful key parser: escape sequences split across reads are reassembled,
 * unknown sequences (modifiers, bracketed paste markers) are dropped, and an
 * LF immediately following a CR (even in another chunk) is not a second Enter.
 */
export function createKeyParser(
  cr: CarriageReturn = { at: Number.NEGATIVE_INFINITY },
): KeyParser {
  let buffer = "";
  return {
    pending: () => buffer !== "",
    flush: () => {
      buffer = "";
    },
    push(chunk, now = Date.now()) {
      const keys: SelectKey[] = [];
      let text = buffer + chunk;
      buffer = "";
      while (text !== "") {
        const ch = text[0] as string;
        if (ch === ESC) {
          const match = complete.exec(text);
          if (match) {
            const key = sequenceKeys[match[0].slice(1)];
            if (key) keys.push(key);
            text = text.slice(match[0].length);
          } else if (incomplete.test(text)) {
            buffer = text;
            break;
          } else text = text.slice(1);
          cr.at = Number.NEGATIVE_INFINITY;
          continue;
        }
        text = text.slice(1);
        if (ch === "\n" && now - cr.at <= CRLF_WINDOW_MS) {
          cr.at = Number.NEGATIVE_INFINITY;
          continue;
        }
        cr.at = ch === "\r" ? now : Number.NEGATIVE_INFINITY;
        if (ch === "\r" || ch === "\n") keys.push({ kind: "enter" });
        else if (ch === "\u0003" || ch === "\u0004")
          keys.push({ kind: "abort" });
        else if (ch === "k") keys.push({ kind: "up" });
        else if (ch === "j") keys.push({ kind: "down" });
        else if (ch >= "0" && ch <= "9")
          keys.push({ kind: "digit", value: Number(ch) });
      }
      return keys;
    },
  };
}

/** Splits one complete raw input chunk into known keys; the rest is dropped. */
export function parseKeys(chunk: string): SelectKey[] {
  const parser = createKeyParser();
  const keys = parser.push(chunk);
  parser.flush();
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
