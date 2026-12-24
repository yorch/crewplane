// Preferences kept in localStorage: theme and brightness, single key shortcuts and alerts.
// Every access is wrapped, because storage can be blocked, full or disabled,
// and each value read back is validated, so a corrupt or hostile string falls
// back to the default. Nothing here touches the DOM.
import { LAYOUT_KEY } from "./config.js";
import { DEFAULT_ALERT_PREFS, sanitizeAlertPrefs } from "./notify-core.js";
import { UI_STATE_KEY } from "./persist.js";

export const THEME_KEY = "crewplane.theme";
export const PALETTE_KEY = "crewplane.palette";
export const TEXT_KEY = "crewplane.text";
export const SHORTCUTS_KEY = "crewplane.shortcuts";
export const ALERTS_KEY = "crewplane.alerts";
/** How bright the theme is; the key keeps the name it had before the themes. */
export const THEMES = ["system", "light", "dark"];
export const THEME_LABELS = { system: "System", light: "Light", dark: "Dark" };

/** The themes, by the name theme.css and theme-boot.js know them by. */
export const PALETTES = {
  crewplane: { label: "Crewplane", about: "Neutral" },
  instrument: { label: "Instrument", about: "Blue-black and cyan" },
  amber: { label: "Amber", about: "Warm, like an amber screen" },
  paper: { label: "Paper", about: "Green-grey, cockpit typefaces" },
};
const DEFAULT_PALETTE = "crewplane";

/** The named storage, or null where the browser blocks it (reading the property throws). */
export function browserStorage(name = "localStorage") {
  try {
    return window[name];
  } catch {
    return null;
  }
}
function read(storage, key) {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function write(storage, key, value) {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
function drop(storage, key) {
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function readTheme(storage) {
  const value = read(storage, THEME_KEY);
  return THEMES.includes(value) ? value : "system";
}
export function writeTheme(storage, theme) {
  if (!THEMES.includes(theme)) return false;
  // "system" is the absence of a choice.
  return theme === "system"
    ? drop(storage, THEME_KEY)
    : write(storage, THEME_KEY, theme);
}

export function readPalette(storage) {
  const value = read(storage, PALETTE_KEY);
  return value && Object.hasOwn(PALETTES, value) ? value : DEFAULT_PALETTE;
}
export function writePalette(storage, name) {
  if (!Object.hasOwn(PALETTES, name)) return false;
  return name === DEFAULT_PALETTE
    ? drop(storage, PALETTE_KEY)
    : write(storage, PALETTE_KEY, name);
}
/** "Monospace everywhere" defaults to off. */
export const readMonoText = (storage) => read(storage, TEXT_KEY) === "mono";
export function writeMonoText(storage, on) {
  return on ? write(storage, TEXT_KEY, "mono") : drop(storage, TEXT_KEY);
}

/** Single key shortcuts default to on. */
export function readShortcuts(storage) {
  return read(storage, SHORTCUTS_KEY) !== "off";
}
export function writeShortcuts(storage, enabled) {
  return enabled
    ? drop(storage, SHORTCUTS_KEY)
    : write(storage, SHORTCUTS_KEY, "off");
}

export function readAlerts(storage) {
  const text = read(storage, ALERTS_KEY);
  if (!text) return sanitizeAlertPrefs(null);
  try {
    return sanitizeAlertPrefs(JSON.parse(text));
  } catch {
    return sanitizeAlertPrefs(null);
  }
}
export function writeAlerts(storage, prefs) {
  return write(storage, ALERTS_KEY, JSON.stringify(sanitizeAlertPrefs(prefs)));
}

/**
 * "Reset saved view state": forgets the remembered Tasks layout, the reload
 * memory (scroll and open notes) and nothing else. Theme, shortcut and alert
 * choices are separate controls and are kept.
 */
export function resetViewState(local, session) {
  const results = [drop(local, LAYOUT_KEY)];
  results.push(drop(session, UI_STATE_KEY));
  return results.every(Boolean);
}

export { DEFAULT_ALERT_PREFS };
