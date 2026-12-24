// Keyboard shortcuts: one document listener driven by the pure keymap in
// keymap-core.js, and the overlay that lists every binding (generated from the
// same table). Single key shortcuts can be switched off (kept in localStorage)
// for people whose assistive technology uses those keys.

import { anyDialogOpen, createModal } from "./dialog-kit.js";
import { el } from "./dom.js";
import { renderKeybar } from "./keybar.js";
import {
  BINDINGS,
  CHORD_TIMEOUT_MS,
  createKeymap,
  isTypingTarget,
} from "./keymap-core.js";
import { closePalette, openPalette, paletteOpen } from "./palette.js";
import { browserStorage, readShortcuts, writeShortcuts } from "./prefs-core.js";
import { hrefFor } from "./route.js";
import { store } from "./store.js";

const keymap = createKeymap();
let singleKeys = true;
let help = null;
let helpToggle = null;
const listeners = new Set();

export function singleKeysEnabled() {
  return singleKeys;
}
export function setSingleKeys(enabled) {
  singleKeys = enabled;
  writeShortcuts(browserStorage(), enabled);
  keymap.reset();
  if (helpToggle) helpToggle.checked = enabled;
  showKeys();
  for (const listener of listeners) listener(enabled);
}
export function onSingleKeysChange(listener) {
  listeners.add(listener);
}

function keyCaps(keys) {
  const wrap = el("span", undefined, "keys");
  keys.forEach((key, position) => {
    if (position > 0 && keys[0] === "g")
      wrap.append(el("span", "then", "keys-then"));
    wrap.append(el("kbd", key));
  });
  return wrap;
}
function buildHelp() {
  help = createModal({
    id: "shortcuts-dialog",
    title: "Keyboard shortcuts",
    className: "shortcuts-dialog",
  });
  const toggle = el("label", undefined, "pref-check");
  helpToggle = el("input");
  helpToggle.type = "checkbox";
  helpToggle.checked = singleKeys;
  helpToggle.setAttribute("aria-describedby", "shortcuts-help");
  helpToggle.addEventListener("change", () =>
    setSingleKeys(helpToggle.checked),
  );
  toggle.append(el("span", "Single-key shortcuts"), helpToggle);
  const note = el(
    "p",
    "Turn these off if your screen reader or other assistive technology uses single keys. Ctrl or Cmd+K and the Search button keep working. Shortcuts never apply while you are typing or while a dialog is open.",
    "note",
  );
  note.id = "shortcuts-help";
  const setting = el("div", undefined, "pref-row");
  setting.append(toggle, note);
  const groups = new Map();
  for (const binding of BINDINGS) {
    groups.set(binding.group, [...(groups.get(binding.group) ?? []), binding]);
  }
  const sections = [];
  for (const [group, bindings] of groups) {
    const section = el("section", undefined, "shortcut-group");
    const heading = el("h3", group);
    section.append(heading);
    if (bindings[0].chord)
      heading.append(
        el("span", " (press g, then the letter within 1.5 seconds)", "count"),
      );
    const table = el("dl", undefined, "shortcut-list");
    for (const binding of bindings) {
      const line = el("div");
      const term = el("dt");
      term.append(keyCaps(binding.keys));
      const description = el("dd", binding.description);
      if (binding.alt)
        description.append(el("span", ` (${binding.alt})`, "count"));
      line.append(term, description);
      table.append(line);
    }
    section.append(table);
    sections.push(section);
  }
  help.body.append(...sections, setting);
}
export function openHelp() {
  if (!help) buildHelp();
  helpToggle.checked = singleKeys;
  help.open();
}

let chordTimer = null;
let shownPending = null;
/** The key bar follows the chord: "g" shows where it can go, until it lapses. */
function showKeys() {
  const { pending } = keymap;
  clearTimeout(chordTimer);
  if (pending)
    chordTimer = setTimeout(() => {
      keymap.reset();
      showKeys();
    }, CHORD_TIMEOUT_MS);
  const state = `${singleKeys}:${pending}`;
  if (state === shownPending) return;
  shownPending = state;
  renderKeybar({ enabled: singleKeys, pending, openHelp });
}

/** Goes to a view with the filters it had, as its sidebar link does. */
const goTo = (view) =>
  window.crewplane.navigate(hrefFor(view, store.filterMemory[view]));

function onKey(event) {
  const palette = paletteOpen();
  const result = keymap.handle(event, {
    typing: isTypingTarget(event.target),
    dialogOpen: anyDialogOpen(),
    paletteOpen: palette,
    singleKeys,
  });
  showKeys();
  if (!result) return;
  if (result.preventDefault) event.preventDefault();
  const { action } = result;
  if (action === "palette") {
    if (palette) closePalette();
    else openPalette();
  } else if (action === "help") openHelp();
  else if (action.startsWith("go:")) goTo(action.slice(3));
}
export function initShortcuts() {
  singleKeys = readShortcuts(browserStorage());
  document.addEventListener("keydown", onKey);
  // A chord left half typed must not survive a focus change.
  window.addEventListener("blur", () => {
    keymap.reset();
    showKeys();
  });
  showKeys();
}
