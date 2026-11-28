import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

/**
 * A small module-graph reader for the layering tests: from named entry files
 * it follows every way one module can load another that can be read from the
 * text, and reports what it cannot read instead of skipping it.
 *
 * Followed: static `import`/`export ... from` (including `import type`,
 * `export * from` and side-effect imports), dynamic `import("...")`,
 * `require("...")`. Not readable, hence a finding: a dynamic `import(...)` or
 * `require(...)` whose argument is not one plain string, `createRequire`,
 * `import.meta.resolve`, and a relative specifier that names no file.
 * Specifiers resolve with or without extension, with `.js` standing for
 * `.ts` and as a directory index. Comments, strings, template literals and
 * regular expressions are skipped by a real tokenizer, not by line prefixes.
 */
type Token =
  | { kind: "word" | "punct"; text: string }
  | { kind: "string"; text: string; plain: boolean };

/** Tokens of `source` with comments removed and string contents kept. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const stack: number[] = []; // brace depths at which a template resumes
  let depth = 0;
  let i = 0;
  const regexAllowed = () => {
    const last = tokens[tokens.length - 1];
    if (!last) return true;
    if (last.kind === "string") return false;
    if (last.kind === "word")
      return [
        "return",
        "typeof",
        "case",
        "in",
        "of",
        "void",
        "delete",
      ].includes(last.text);
    return !")]}".includes(last.text);
  };
  /** Reads a template literal body from `i` (after the backtick or a `}`). */
  const template = (): void => {
    let text = "";
    let plain = true;
    while (i < source.length) {
      const ch = source[i] as string;
      if (ch === "\\") {
        text += source.slice(i, i + 2);
        i += 2;
      } else if (ch === "`") {
        i++;
        tokens.push({ kind: "string", text, plain });
        return;
      } else if (ch === "$" && source[i + 1] === "{") {
        plain = false;
        i += 2;
        stack.push(depth);
        depth++;
        tokens.push({ kind: "string", text, plain: false });
        tokens.push({ kind: "punct", text: "${" });
        return; // the main loop continues in code mode until the matching }
      } else {
        text += ch;
        i++;
      }
    }
  };
  while (i < source.length) {
    const ch = source[i] as string;
    const next = source[i + 1];
    if (/\s/.test(ch)) i++;
    else if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (ch === '"' || ch === "'") {
      let text = "";
      i++;
      while (i < source.length && source[i] !== ch && source[i] !== "\n") {
        if (source[i] === "\\") {
          text += source.slice(i, i + 2);
          i += 2;
        } else text += source[i++];
      }
      i++;
      tokens.push({ kind: "string", text, plain: true });
    } else if (ch === "`") {
      i++;
      template();
    } else if (ch === "/" && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < source.length && (source[i] !== "/" || inClass)) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "\n") break;
        i++;
      }
      i++;
      while (/[a-z]/i.test(source[i] ?? "")) i++;
      tokens.push({ kind: "punct", text: "/re/" });
    } else if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (/[\w$]/.test(source[end] ?? "")) end++;
      tokens.push({ kind: "word", text: source.slice(i, end) });
      i = end;
    } else if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (/[\w.]/.test(source[end] ?? "")) end++;
      tokens.push({ kind: "word", text: source.slice(i, end) });
      i = end;
    } else {
      if (ch === "{") depth++;
      if (ch === "}") {
        depth--;
        if (stack.length && stack[stack.length - 1] === depth) {
          stack.pop();
          tokens.push({ kind: "punct", text: "}$" });
          i++;
          template();
          continue;
        }
      }
      tokens.push({ kind: "punct", text: ch });
      i++;
    }
  }
  return tokens;
}

export interface Finding {
  file: string;
  problem: string;
}
export interface Edge {
  from: string;
  to: string;
}

/** Specifiers a module loads, and what in it cannot be followed. */
export function dependencies(source: string) {
  const tokens = tokenize(source);
  const specifiers: string[] = [];
  const unreadable: string[] = [];
  const at = (n: number) => tokens[n];
  const isWord = (n: number, text: string) =>
    at(n)?.kind === "word" && at(n)?.text === text;
  const isPunct = (n: number, text: string) =>
    at(n)?.kind === "punct" && at(n)?.text === text;
  /** `name ( "literal" )` or `name ( "literal" , ...`. */
  const call = (n: number, name: string) => {
    const arg = at(n + 2);
    if (
      arg?.kind === "string" &&
      arg.plain &&
      (isPunct(n + 3, ")") || isPunct(n + 3, ","))
    )
      specifiers.push(arg.text);
    else unreadable.push(`${name}() with a computed or template argument`);
  };
  for (let n = 0; n < tokens.length; n++) {
    const token = tokens[n] as Token;
    if (token.kind !== "word") continue;
    const dotted = isPunct(n - 1, ".");
    if (token.text === "createRequire")
      unreadable.push("createRequire (cannot be followed)");
    else if (token.text === "resolve" && dotted && isWord(n - 2, "meta"))
      unreadable.push("import.meta.resolve (cannot be followed)");
    else if (token.text === "require" && !dotted && isPunct(n + 1, "("))
      call(n, "require");
    else if (token.text === "import" && !dotted) {
      if (isPunct(n + 1, "(")) call(n, "import");
      else if (at(n + 1)?.kind === "string")
        specifiers.push((at(n + 1) as Token).text);
      else if (!isPunct(n + 1, ".")) fromClause(n + 1);
    } else if (token.text === "export" && !dotted) {
      if (isPunct(n + 1, "*") || isPunct(n + 1, "{") || isWord(n + 1, "type"))
        fromClause(n + 1);
    }
  }
  /** Scans a clause (`{a, b}`, `* as x`, `type ...`, `x`) to its `from "..."`. */
  function fromClause(start: number) {
    let braces = 0;
    for (let n = start; n < tokens.length; n++) {
      const t = tokens[n] as Token;
      if (t.kind === "punct") {
        if (t.text === "{") braces++;
        else if (t.text === "}") braces--;
        else if (t.text === ";" && braces <= 0) return;
        else if (t.text === "=" && braces <= 0) return; // `export const x =` or `import a = require()`
      }
      if (braces <= 0 && t.kind === "word" && t.text === "from") {
        const spec = tokens[n + 1];
        if (spec?.kind === "string") specifiers.push(spec.text);
        return;
      }
      if (
        braces <= 0 &&
        t.kind === "word" &&
        [
          "const",
          "let",
          "var",
          "function",
          "class",
          "interface",
          "enum",
          "default",
          "async",
          "abstract",
        ].includes(t.text)
      )
        return;
    }
  }
  return { specifiers, unreadable };
}

const codeFile = /\.(?:ts|mts|cts|mjs|cjs|js|tsx)$/;
/** The file a relative specifier names, or null. */
export function resolveSpecifier(
  from: string,
  specifier: string,
): string | null {
  const base = resolve(dirname(from), specifier);
  const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
  const stem = base.replace(/\.(?:js|mjs|cjs)$/, "");
  const candidates = [
    base,
    ...[".ts", ".mts", ".cts", ".tsx", ".mjs", ".js", ".cjs", ".json"].map(
      (ext) => `${base}${ext}`,
    ),
    ...(stem === base
      ? []
      : [".ts", ".mts", ".cts", ".tsx"].map((ext) => `${stem}${ext}`)),
    ...["index.ts", "index.mts", "index.mjs", "index.js"].map((name) =>
      resolve(base, name),
    ),
  ];
  return candidates.find(isFile) ?? null;
}

/** Everything reachable from `roots`, with the finding for anything unreadable. */
export function reach(roots: string[]) {
  const parent = new Map<string, string | null>();
  const findings: Finding[] = [];
  const queue: string[] = [];
  for (const root of roots)
    if (!parent.has(root)) {
      parent.set(root, null);
      queue.push(root);
    }
  while (queue.length) {
    const file = queue.shift() as string;
    if (!codeFile.test(file)) continue;
    const { specifiers, unreadable } = dependencies(readFileSync(file, "utf8"));
    for (const problem of unreadable) findings.push({ file, problem });
    for (const specifier of specifiers) {
      if (!specifier.startsWith(".")) continue; // node: and packages
      const target = resolveSpecifier(file, specifier);
      if (!target) {
        findings.push({
          file,
          problem: `relative import "${specifier}" names no file`,
        });
        continue;
      }
      if (!parent.has(target)) {
        parent.set(target, file);
        queue.push(target);
      }
    }
  }
  const chain = (file: string, src: string) => {
    const path: string[] = [];
    for (let at: string | null | undefined = file; at; at = parent.get(at))
      path.unshift(relative(src, at));
    return path.join(" -> ");
  };
  return { files: new Set(parent.keys()), findings, chain };
}
