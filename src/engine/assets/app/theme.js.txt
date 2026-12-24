// The look, in three independent choices. The theme (a set of colours and
// typefaces) sets html[data-palette]; its brightness sets html[data-theme],
// where "system" follows the operating system; "Monospace everywhere" sets
// html[data-text]. A default is the absence of the attribute. theme-boot.js has
// already applied what was saved before the first paint; this module changes it
// afterwards and saves it. Attributes are the only thing JavaScript touches:
// every colour and typeface comes from theme.css.
import {
  browserStorage,
  PALETTE_KEY,
  readMonoText,
  readPalette,
  readTheme,
  TEXT_KEY,
  THEME_KEY,
  writeMonoText,
  writePalette,
  writeTheme,
} from "./prefs-core.js";

let current = "system";
let palette = "crewplane";
let monoText = false;
const listeners = new Set();

/** Called after the look changes here or in another tab. */
export function onThemeChange(listener) {
  listeners.add(listener);
}
export const currentTheme = () => current;
export const currentPalette = () => palette;
export const currentMonoText = () => monoText;

function mark(name, value, byDefault) {
  if (value === byDefault) delete document.documentElement.dataset[name];
  else document.documentElement.dataset[name] = value;
}
function apply(next) {
  current = next.theme ?? current;
  palette = next.palette ?? palette;
  monoText = next.monoText ?? monoText;
  mark("theme", current, "system");
  mark("palette", palette, "crewplane");
  mark("text", monoText ? "mono" : "", "");
  for (const listener of listeners) listener();
}
export function setTheme(theme) {
  apply({ theme });
  return writeTheme(browserStorage(), theme);
}
export function setPalette(name) {
  apply({ palette: name });
  return writePalette(browserStorage(), name);
}
export function setMonoText(on) {
  apply({ monoText: on });
  return writeMonoText(browserStorage(), on);
}
const applySaved = () => {
  const storage = browserStorage();
  apply({
    theme: readTheme(storage),
    palette: readPalette(storage),
    monoText: readMonoText(storage),
  });
};
export function initTheme() {
  applySaved();
  // Another tab changing a choice applies here too.
  window.addEventListener("storage", (event) => {
    if ([THEME_KEY, PALETTE_KEY, TEXT_KEY, null].includes(event.key))
      applySaved();
  });
}
