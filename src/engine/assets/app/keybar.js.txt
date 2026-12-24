// The line of keys at the foot of the page, as terminal programs have it: the
// ones used most, or, once "g" is pressed, every view it can go to. It repeats
// what the shortcuts overlay lists, so only its button is told to a screen
// reader. The styles hide it where there is no keyboard to speak of.
import { el } from "./dom.js";
import { CHORD_PREFIX, NAV_CHORDS } from "./keymap-core.js";
import { $ } from "./store.js";

const COMMON = ["o", "t", "a", "m", "r"];

function key(caps, label, className = "") {
  const node = el("span", undefined, `keybar-key ${className}`);
  node.setAttribute("aria-hidden", "true");
  node.append(el("kbd", caps), el("span", label));
  return node;
}
const view = ([letter, [, label]], prefix = "") =>
  key(`${prefix}${letter}`, label.toLowerCase());

let keys = null;
/** The button stays in place, so a redraw never takes the focus from it. */
function build(bar, openHelp) {
  keys = el("div", undefined, "keybar-keys");
  const all = el("button", undefined, "keybar-key keybar-all");
  all.type = "button";
  all.setAttribute("aria-label", "All keyboard shortcuts");
  all.append(el("kbd", "?"), el("span", "all keys"));
  all.addEventListener("click", openHelp);
  bar.replaceChildren(keys, all);
}

/** Draws the bar: hidden without single-key shortcuts, or waiting after "g". */
export function renderKeybar({ enabled, pending, openHelp }) {
  const bar = $("keybar");
  bar.hidden = !enabled;
  if (!keys) build(bar, openHelp);
  bar.classList.toggle("is-pending", pending);
  const chords = Object.entries(NAV_CHORDS);
  keys.replaceChildren(
    ...(pending
      ? [
          key(CHORD_PREFIX, "go to", "is-held"),
          ...chords.map((chord) => view(chord)),
        ]
      : [
          ...chords
            .filter(([letter]) => COMMON.includes(letter))
            .map((chord) => view(chord, `${CHORD_PREFIX} `)),
          key("/", "search"),
          key("esc", "close", "keybar-close"),
        ]),
  );
}
