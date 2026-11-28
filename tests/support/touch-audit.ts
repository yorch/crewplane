import type { Page } from "@playwright/test";

/**
 * Shared measuring code for the touch-target rule (docs/dashboard-design.md,
 * "Touch targets"). Used by tests/dashboard-touch-browser.test.ts (source
 * execution, synthetic fixture) and tests/dashboard-browser.test.ts (the
 * compiled executable, a different fixture), so both prove the same thing with
 * the same definition of "an interactive element". Nothing is listed by hand:
 * the audit walks the live DOM, so a control added later is covered the moment
 * it exists.
 */

export const TOUCH_MINIMUM = 44;

/**
 * Init script: remembers which elements ever received a click-like listener,
 * so a `div` with a handler (no role, no tabindex) is still measured. Install
 * it with `page.addInitScript(trackClickListeners)` before navigation.
 */
export const trackClickListeners = () => {
  const marked = new WeakSet<EventTarget>();
  const original = EventTarget.prototype.addEventListener;
  const types = [
    "click",
    "pointerdown",
    "pointerup",
    "mousedown",
    "touchstart",
    "dblclick",
  ];
  EventTarget.prototype.addEventListener = function (
    this: EventTarget,
    type: string,
    ...rest: unknown[]
  ) {
    if (types.includes(type)) marked.add(this);
    return (original as (...args: unknown[]) => void).call(this, type, ...rest);
  } as typeof EventTarget.prototype.addEventListener;
  (
    window as unknown as { __touchClickable: (n: EventTarget) => boolean }
  ).__touchClickable = (node) => marked.has(node);
};

export interface TouchAudit {
  measured: number;
  offenders: string[];
  overlaps: string[];
  /** Every element carrying data-touch-exempt, as "<kind>: <tag.classes>". */
  exempt: string[];
  exemptionProblems: string[];
  focusableProblems: string[];
  /** Pseudo-element hit areas on interactive elements ("a.card-link::after"). */
  hitAreas: string[];
  /** A control inside a stretched hit area that the stretched link covers. */
  hitAreaProblems: string[];
}

/**
 * Runs in the page (it is serialised: no outer references). Measures every
 * element a finger could plausibly try to hit: native controls, widget roles,
 * focusable elements, elements with a click listener and elements with
 * `cursor: pointer`. Problems come back as plain strings (a selector path and
 * a size), so a failure names the control to fix.
 */
export const auditPage = (minimum: number): TouchAudit => {
  const strict = [
    "a[href]",
    "button",
    "summary",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "[role=button]",
    "[role=tab]",
    "[role=option]",
    "[role=menuitem]",
    "[role=link]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=switch]",
    "[role=slider]",
    "[role=combobox]",
    "[data-node-id]",
    "[tabindex]:not([tabindex^='-'])",
    "[contenteditable]:not([contenteditable=false])",
  ].join(",");
  const widgetRoles = [
    "button",
    "tab",
    "option",
    "menuitem",
    "link",
    "checkbox",
    "radio",
    "switch",
    "slider",
    "combobox",
  ];
  const native = ["A", "BUTTON", "SUMMARY", "INPUT", "SELECT", "TEXTAREA"];
  const clickable = (
    window as unknown as { __touchClickable?: (n: EventTarget) => boolean }
  ).__touchClickable;
  const path = (node: Element) => {
    const parts: string[] = [];
    let current: Element | null = node;
    while (current && parts.length < 4 && current.tagName !== "BODY") {
      const id = current.id ? `#${current.id}` : "";
      const classes = (current.getAttribute("class") ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2);
      parts.unshift(
        `${current.tagName.toLowerCase()}${id}${classes.map((c) => `.${c}`).join("")}`,
      );
      if (id) break;
      current = current.parentElement;
    }
    const label = (node.getAttribute("aria-label") ?? node.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 28);
    return `${parts.join(" > ")} "${label}"`;
  };
  const shown = (node: Element) => {
    if (node.closest("[hidden], [inert], dialog:not([open])")) return false;
    return (node as HTMLElement).checkVisibility({
      visibilityProperty: true,
      contentVisibilityAuto: true,
    });
  };
  const result: TouchAudit = {
    measured: 0,
    offenders: [],
    overlaps: [],
    exempt: [],
    exemptionProblems: [],
    focusableProblems: [],
    hitAreas: [],
    hitAreaProblems: [],
  };
  const boxes: Array<{
    node: Element;
    label: string;
    rect: { left: number; top: number; right: number; bottom: number };
    layer: Element | null;
  }> = [];
  // An open dialog covers the page: its controls are the only reachable ones.
  const open = document.querySelectorAll("dialog[open]");
  const inScope = (node: Element) =>
    open.length === 0 || [...open].some((dialog) => dialog.contains(node));
  // The part of a box a finger can reach: scroll containers clip it.
  const reachable = (node: Element, rect: DOMRect) => {
    let left = rect.left;
    let top = rect.top;
    let right = rect.right;
    let bottom = rect.bottom;
    for (
      let parent = node.parentElement;
      parent && parent !== document.documentElement;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible")
        continue;
      const box = parent.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      if (style.overflowY !== "visible") {
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
      }
    }
    return { left, top, right, bottom };
  };
  // Fixed and sticky bars float over scrolled content by design.
  const layerOf = (node: Element) => {
    for (let n: Element | null = node; n; n = n.parentElement) {
      const position = getComputedStyle(n).position;
      if (position === "fixed" || position === "sticky") return n;
    }
    return null;
  };
  const seen = new Set<Element>();
  const stretched: Array<{ link: Element; host: Element }> = [];
  for (const node of document.querySelectorAll("body *")) {
    if (!shown(node) || !inScope(node)) continue;
    const role = node.getAttribute("role") ?? "";
    const style = getComputedStyle(node);
    const isStrict = node.matches(strict);
    const isWidget =
      native.includes(node.tagName) ||
      widgetRoles.includes(role) ||
      node.hasAttribute("data-node-id");
    // What else a finger could try: a listener, a pointer cursor (only where
    // the parent does not already have one, so a link's children do not count),
    // or a label that forwards to a control.
    let why = "";
    if (isStrict) why = "strict";
    else if (
      node.tagName === "LABEL" &&
      node.querySelector("input[type=checkbox], input[type=radio]")
    )
      why = "label";
    else if (clickable?.(node) && node !== document.body) why = "listener";
    else if (
      style.cursor === "pointer" &&
      node.parentElement &&
      getComputedStyle(node.parentElement).cursor !== "pointer"
    )
      why = "cursor";
    if (!why) continue;
    if (isStrict && !isWidget) {
      // Focusable only so the keyboard can scroll it: it must really scroll
      // (or be a table or list that a wrapper scrolls), never be a hidden
      // click target.
      const scrolls =
        ["auto", "scroll"].includes(style.overflowX) ||
        ["auto", "scroll"].includes(style.overflowY);
      const frame = node.closest("[class*=scroll], [data-scroll-key]");
      if (!scrolls && !frame && !["TABLE", "OL", "UL"].includes(node.tagName))
        result.focusableProblems.push(path(node));
      continue;
    }
    let target: Element = node;
    if (
      node instanceof HTMLInputElement &&
      ["checkbox", "radio"].includes(node.type)
    ) {
      // A checkbox is hit through its label, the thing a finger lands on.
      const label = node.labels?.[0];
      if (label) target = label;
    }
    if (seen.has(target)) continue;
    seen.add(target);
    const rect = target.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    // A pseudo-element that stretches over an ancestor is a hit area too.
    for (const pseudo of ["::before", "::after"] as const) {
      const pseudoStyle = getComputedStyle(node, pseudo);
      if (
        pseudoStyle.content === "none" ||
        pseudoStyle.content === "normal" ||
        !["absolute", "fixed"].includes(pseudoStyle.position)
      )
        continue;
      let host: Element | null = node.parentElement;
      while (host && getComputedStyle(host).position === "static")
        host = host.parentElement;
      const reaches =
        pseudoStyle.top === "0px" &&
        pseudoStyle.left === "0px" &&
        pseudoStyle.right === "0px" &&
        pseudoStyle.bottom === "0px";
      result.hitAreas.push(
        `${node.tagName.toLowerCase()}${(node.getAttribute("class") ?? "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map((c) => `.${c}`)
          .join("")}${pseudo}${reaches ? " (stretched)" : ""}`,
      );
      if (reaches && host) stretched.push({ link: node, host });
    }
    const exemption = node.closest("[data-touch-exempt]");
    if (exemption) continue;
    result.measured += 1;
    // Overlap is judged on real widgets only: a delegated listener on a big
    // container is not a target a finger competes for.
    if (why === "strict" || why === "label")
      boxes.push({
        node: target,
        label: path(node),
        rect: reachable(target, rect),
        layer: layerOf(target),
      });
    if (rect.width < minimum - 0.5 || rect.height < minimum - 0.5)
      result.offenders.push(
        `${why === "strict" ? "" : `[${why}] `}${path(node)} ${Math.round(rect.width * 10) / 10}x${Math.round(rect.height * 10) / 10}`,
      );
  }
  // Adjacent targets must not share pixels: a finger on one must not be a
  // finger on the other (nested controls are a different defect, reported too).
  for (let a = 0; a < boxes.length; a++)
    for (let b = a + 1; b < boxes.length; b++) {
      const one = boxes[a];
      const two = boxes[b];
      if (!one || !two || one.node === two.node || one.layer !== two.layer)
        continue;
      const x =
        Math.min(one.rect.right, two.rect.right) -
        Math.max(one.rect.left, two.rect.left);
      const y =
        Math.min(one.rect.bottom, two.rect.bottom) -
        Math.max(one.rect.top, two.rect.top);
      if (x > 1 && y > 1)
        result.overlaps.push(`${one.label} overlaps ${two.label}`);
    }
  // A stretched link makes its whole host the hit area. Every other control in
  // that host must sit above it: the point at its centre must reach it.
  for (const { link, host } of stretched)
    for (const other of host.querySelectorAll(strict)) {
      if (other === link || link.contains(other) || !shown(other)) continue;
      (other as HTMLElement).scrollIntoView({ block: "center" });
      const rect = other.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      if (!hit || (hit !== other && !other.contains(hit)))
        result.hitAreaProblems.push(
          `${path(other)} is covered by the stretched ${path(link)}`,
        );
    }
  // The only exemption that exists: the graph canvas, whose nodes are all
  // also real buttons in a list beside it. There is no "inline" exemption.
  for (const node of document.querySelectorAll("[data-touch-exempt]")) {
    const kind = node.getAttribute("data-touch-exempt");
    const own = (node.getAttribute("class") ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .join(".");
    result.exempt.push(
      `${kind}: ${node.tagName.toLowerCase()}${own ? `.${own}` : ""}`,
    );
    if (kind === "equivalent" && node.tagName.toLowerCase() === "svg") {
      const list = node
        .closest(".relay-graph")
        ?.querySelector(".relay-graph-nodes button, .relay-graph-nodes a");
      if (!list) result.exemptionProblems.push(`no list: ${path(node)}`);
    } else result.exemptionProblems.push(`${kind}: ${path(node)}`);
  }
  return result;
};

/** The one thing allowed to carry data-touch-exempt. */
export const ALLOWED_EXEMPTIONS = ["equivalent: svg.relay-graph-svg"];

export const formatAudit = (result: TouchAudit, minimum = TOUCH_MINIMUM) =>
  [
    `${result.offenders.length} under ${minimum}px:`,
    ...result.offenders.map((line) => `  ${line}`),
    ...(result.overlaps.length
      ? ["overlapping targets:", ...result.overlaps.map((l) => `  ${l}`)]
      : []),
    ...(result.exemptionProblems.length
      ? ["bad exemptions:", ...result.exemptionProblems.map((l) => `  ${l}`)]
      : []),
    ...(result.focusableProblems.length
      ? [
          "focusable non-widgets that do not scroll:",
          ...result.focusableProblems.map((l) => `  ${l}`),
        ]
      : []),
    ...(result.hitAreaProblems.length
      ? ["covered by a stretched link:", ...result.hitAreaProblems]
      : []),
  ].join("\n");

export const hasProblems = (result: TouchAudit) =>
  result.offenders.length > 0 ||
  result.overlaps.length > 0 ||
  result.exemptionProblems.length > 0 ||
  result.focusableProblems.length > 0 ||
  result.hitAreaProblems.length > 0;

/** Exemption markers that are not the allowed ones (an "inline" one included). */
export const unexpectedExemptions = (found: Iterable<string>) =>
  [...new Set(found)].filter((entry) => !ALLOWED_EXEMPTIONS.includes(entry));

const LONG_NAME = "a-very-long-synthetic-lane-name-that-overflows-the-row-0123";

interface TruncationCandidate {
  index: number;
  name: string;
}

/**
 * Components that truncate text inside or around an interactive element must
 * still truncate with the 44px rule applied: a long synthetic name gets
 * `text-overflow: ellipsis` computed on a block container that overflows, an
 * ellipsis is really painted (the region at the end of the element differs
 * from the same element with `text-overflow: clip`), and the control is still
 * at least `minimum` tall. Candidates are found from the computed style of
 * the live DOM (any element with an ellipsis or a line clamp that is, holds or
 * sits in a control), never from a list. Returns the problems and the names of
 * the components that were checked.
 */
export async function checkTruncation(
  page: Page,
  minimum = TOUCH_MINIMUM,
): Promise<{ problems: string[]; checked: string[] }> {
  const candidates: TruncationCandidate[] = await page.evaluate(() => {
    const controls =
      "a[href], button, summary, select, [role=button], [role=tab], [role=option], [role=menuitem], [role=link]";
    const found: TruncationCandidate[] = [];
    let index = 0;
    for (const old of document.querySelectorAll("[data-truncation-probe]"))
      old.removeAttribute("data-truncation-probe");
    for (const node of document.querySelectorAll("body *")) {
      if (
        !(node as HTMLElement).checkVisibility({ visibilityProperty: true }) ||
        node.closest("[hidden], dialog:not([open])")
      )
        continue;
      const style = getComputedStyle(node);
      const clamp = style.getPropertyValue("-webkit-line-clamp");
      if (style.textOverflow !== "ellipsis" && (!clamp || clamp === "none"))
        continue;
      if (!node.closest(controls) && !node.querySelector(controls)) continue;
      // Only a leaf holding text can be given a long name safely.
      if (node.children.length > 0) continue;
      node.setAttribute("data-truncation-probe", String(index));
      const classes = (node.getAttribute("class") ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .join(".");
      found.push({
        index: index++,
        name: `${node.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`,
      });
    }
    return found;
  });
  const problems: string[] = [];
  const checked: string[] = [];
  for (const { index, name } of candidates) {
    const probe = page.locator(`[data-truncation-probe="${index}"]`);
    // A re-render of the view (a snapshot that changed under the audit) drops
    // the marker; say so at once instead of waiting out the action timeout.
    if ((await probe.count()) === 0)
      throw new Error(
        `${name} (probe ${index}) was removed: the view re-rendered during the audit`,
      );
    const facts = await probe.evaluate((node, longName) => {
      const element = node as HTMLElement;
      element.textContent = longName;
      element.scrollIntoView({ block: "center" });
      const style = getComputedStyle(element);
      const controls =
        "a[href], button, summary, select, [role=button], [role=tab], [role=option], [role=menuitem], [role=link]";
      const control = element.closest(controls) ?? element;
      const box = element.getBoundingClientRect();
      const controlBox = control.getBoundingClientRect();
      return {
        display: style.display,
        overflowX: style.overflowX,
        textOverflow: style.textOverflow,
        whiteSpace: style.whiteSpace,
        lineClamp: style.getPropertyValue("-webkit-line-clamp"),
        overflows:
          element.scrollWidth > element.clientWidth ||
          element.scrollHeight > element.clientHeight,
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
        controlHeight: controlBox.height,
        controlWidth: controlBox.width,
      };
    }, LONG_NAME);
    checked.push(name);
    const label = `${name} ${JSON.stringify(facts)}`;
    const clamped = facts.lineClamp && facts.lineClamp !== "none";
    if (clamped) {
      if (facts.display !== "-webkit-box" && facts.display !== "box")
        problems.push(`line clamp without a box: ${label}`);
    } else {
      if (facts.textOverflow !== "ellipsis")
        problems.push(`text-overflow is ${facts.textOverflow}: ${label}`);
      if (
        !["block", "inline-block", "flow-root", "list-item"].includes(
          facts.display,
        )
      )
        problems.push(
          `display ${facts.display} cannot paint an ellipsis: ${label}`,
        );
      if (facts.overflowX === "visible")
        problems.push(`overflow is visible: ${label}`);
    }
    if (!facts.overflows) problems.push(`does not truncate: ${label}`);
    if (facts.controlHeight < minimum - 0.5)
      problems.push(`control is ${facts.controlHeight}px tall: ${label}`);
    if (!clamped && facts.overflows) {
      // Is an ellipsis really painted? The element as drawn must differ from
      // the same element with text-overflow: clip (an ellipsis replaces the
      // cut glyph; a hard clip leaves it half drawn).
      // A menu or dialog over the element would hide the difference: refuse.
      const topmost = await probe.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return hit === node;
      });
      if (!topmost) {
        problems.push(`covered by something else, cannot be checked: ${label}`);
        continue;
      }
      const shoot = () =>
        probe.screenshot({ animations: "disabled", caret: "hide" });
      const painted = await shoot();
      await probe.evaluate((node) => {
        (node as HTMLElement).style.textOverflow = "clip";
      });
      const clipped = await shoot();
      await probe.evaluate((node) => {
        (node as HTMLElement).style.textOverflow = "";
      });
      if (painted.equals(clipped))
        problems.push(
          `no ellipsis is painted (identical to text-overflow: clip): ${label}`,
        );
    }
  }
  return { problems, checked };
}
