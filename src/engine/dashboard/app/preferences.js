// The one Preferences dialog (opened from the sidebar): theme, single key
// shortcuts, alerts and "reset saved view state". Every control has a visible
// label, nothing is requested without a click, and each change applies at once
// and is saved to localStorage when storage is available.

import { createModal } from "./dialog-kit.js";
import { el } from "./dom.js";
import {
  alertPrefs,
  notificationSupport,
  requestDesktopPermission,
  saveAlertPrefs,
} from "./notify.js";
import { CATEGORIES, CATEGORY_LABELS } from "./notify-core.js";
import {
  browserStorage,
  resetViewState,
  THEME_LABELS,
  THEMES,
} from "./prefs-core.js";
import {
  onSingleKeysChange,
  setSingleKeys,
  singleKeysEnabled,
} from "./shortcuts.js";
import { currentTheme, onThemeChange, setTheme } from "./theme.js";

let modal = null;
let refs = null;

function permissionText() {
  const permission = notificationSupport();
  if (permission === "unsupported")
    return "This browser does not support desktop notifications. The tab title count still works.";
  if (permission === "granted")
    return "Desktop alerts are allowed in this browser.";
  if (permission === "denied")
    return "Desktop alerts are blocked in this browser. Change the site permission in the browser to allow them.";
  return "The browser will ask for permission when you choose Enable desktop alerts.";
}
/** Updates every control from the saved state (theme buttons are shared). */
export function syncPreferences() {
  const theme = currentTheme();
  for (const node of document.querySelectorAll("[data-theme-choice]")) {
    const on = node.dataset.themeChoice === theme;
    if (node.tagName === "INPUT") node.checked = on;
    else node.setAttribute("aria-pressed", String(on));
  }
  if (!refs) return;
  const prefs = alertPrefs();
  refs.shortcuts.checked = singleKeysEnabled();
  refs.badge.checked = prefs.badge;
  refs.desktop.checked = prefs.desktop && notificationSupport() === "granted";
  const granted = notificationSupport() === "granted";
  refs.desktop.disabled = !granted;
  refs.desktopWrap.hidden = !granted;
  refs.desktopName.hidden = granted;
  refs.enable.hidden = granted;
  refs.enable.disabled = ["denied", "unsupported"].includes(
    notificationSupport(),
  );
  refs.visible.checked = prefs.whenVisible;
  for (const [name, box] of refs.categories)
    box.checked = prefs.categories[name];
  refs.permission.textContent = permissionText();
}
/** One line of the list: a name, its control at the right, help below. */
let helpCount = 0;
function row(name, control, help) {
  const node = el("div", undefined, "pref-row");
  node.append(name, ...(control ? [control] : []));
  if (help) {
    const note = typeof help === "string" ? el("p", help, "note") : help;
    note.id = `pref-help-${++helpCount}`;
    node
      .querySelector("input, button")
      ?.setAttribute("aria-describedby", note.id);
    node.append(note);
  }
  return node;
}
function checkbox(label, onChange) {
  const wrap = el("label", undefined, "pref-check");
  const input = el("input");
  input.type = "checkbox";
  input.addEventListener("change", () => onChange(input.checked));
  wrap.append(el("span", label), input);
  return [wrap, input];
}
function group(title, ...rows) {
  const node = el("fieldset", undefined, "pref-group");
  node.append(el("legend", title), ...rows);
  return node;
}
function update(change) {
  const prefs = alertPrefs();
  change(prefs);
  saveAlertPrefs(prefs);
  syncPreferences();
}
function build() {
  modal = createModal({
    id: "preferences-dialog",
    title: "Preferences",
    className: "preferences-dialog",
  });
  refs = { categories: new Map() };

  const radios = el("div", undefined, "pref-radios");
  for (const choice of THEMES) {
    const wrap = el("label", undefined, "pref-radio");
    const input = el("input");
    input.type = "radio";
    input.name = "pref-theme";
    input.dataset.themeChoice = choice;
    input.addEventListener("change", () => {
      setTheme(choice);
      syncPreferences();
    });
    wrap.append(input, el("span", THEME_LABELS[choice]));
    radios.append(wrap);
  }

  const [shortcutsWrap, shortcutsBox] = checkbox(
    "Single-key shortcuts",
    setSingleKeys,
  );
  refs.shortcuts = shortcutsBox;

  const [badgeWrap, badgeBox] = checkbox(
    "Show a count in the tab title",
    (on) =>
      update((prefs) => {
        prefs.badge = on;
      }),
  );
  refs.badge = badgeBox;
  // Until the browser allows alerts, the button that asks stands in the place
  // of the switch.
  const [desktopWrap, desktopBox] = checkbox("Desktop alerts", (on) =>
    update((prefs) => {
      prefs.desktop = on;
    }),
  );
  refs.desktop = desktopBox;
  refs.desktopWrap = desktopWrap;
  refs.desktopName = el("span", "Desktop alerts");
  refs.enable = el("button", "Enable desktop alerts");
  refs.enable.type = "button";
  refs.enable.addEventListener("click", async () => {
    await requestDesktopPermission();
    if (notificationSupport() === "granted") {
      update((prefs) => {
        prefs.desktop = true;
      });
      refs.desktop.focus();
    } else syncPreferences();
  });
  refs.permission = el("p", undefined, "note");
  refs.permission.setAttribute("role", "status");
  const desktopRow = row(desktopWrap, null, refs.permission);
  desktopRow.prepend(refs.desktopName, refs.enable);
  const [visibleWrap, visibleBox] = checkbox(
    "Also alert while this tab is open and focused",
    (on) =>
      update((prefs) => {
        prefs.whenVisible = on;
      }),
  );
  refs.visible = visibleBox;
  const what = CATEGORIES.map((name) => {
    const [wrap, box] = checkbox(CATEGORY_LABELS[name], (on) =>
      update((prefs) => {
        prefs.categories[name] = on;
      }),
    );
    refs.categories.set(name, box);
    return row(wrap);
  });

  const resetButton = el("button", "Reset saved view state");
  resetButton.type = "button";
  const resetStatus = el("p", undefined, "note");
  resetStatus.setAttribute("role", "status");
  resetButton.addEventListener("click", () => {
    const local = browserStorage();
    const session = browserStorage("sessionStorage");
    resetStatus.textContent = resetViewState(local, session)
      ? "Saved layout, scroll positions and open notes were cleared. Theme, shortcut and alert choices were kept."
      : "Some saved state could not be cleared (storage is not available).";
  });
  const resetRow = row(
    el("span", "Saved view state"),
    resetButton,
    "Forgets the Tasks layout, and the scroll positions and open notes kept for a reload.",
  );
  resetRow.append(resetStatus);

  modal.body.append(
    group(
      "This browser",
      row(
        el("span", "Theme"),
        radios,
        "System follows your operating system setting.",
      ),
      row(
        shortcutsWrap,
        null,
        "Turn these off if your assistive technology uses single keys. Ctrl or Cmd+K and the Search button keep working.",
      ),
      resetRow,
    ),
    group(
      "Alerts",
      row(
        badgeWrap,
        null,
        "Alerts are off until you turn them on. They show counts and fixed phrases only, never message text, and nothing is announced for what was already on screen when the page opened.",
      ),
      desktopRow,
      row(visibleWrap),
    ),
    group("Alert me when", ...what),
  );
  onSingleKeysChange(syncPreferences);
}
export function openPreferences() {
  if (!modal) build();
  syncPreferences();
  modal.open();
}
export function initPreferences() {
  // A theme chosen in another tab must update the pressed state here too.
  onThemeChange(syncPreferences);
  document
    .getElementById("prefs-open")
    ?.addEventListener("click", openPreferences);
  for (const node of document.querySelectorAll("[data-theme-choice]"))
    if (node.tagName === "BUTTON")
      node.addEventListener("click", () => {
        setTheme(node.dataset.themeChoice);
        syncPreferences();
      });
  syncPreferences();
}
