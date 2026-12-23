import { $, store } from "./store.js";

export function activeView() {
  return $(`view-${store.route.view}`);
}
const keyed = (key) => [
  ...(activeView()?.querySelectorAll(`[data-focus-key="${CSS.escape(key)}"]`) ??
    []),
];
const firstRowId = () =>
  activeView()?.querySelector("[data-message-id]")?.dataset.messageId;
/**
 * The first message row in view and where it is. New messages are listed above
 * it, so restoring the page offset alone would move what is being read. Older
 * messages somebody asked to load are not: those should come into view.
 */
function rowInView() {
  if (window.scrollY <= 0) return null;
  for (const node of activeView()?.querySelectorAll("[data-message-id]") ??
    []) {
    const { top, height } = node.getBoundingClientRect();
    if (height && top >= 0)
      return top < window.innerHeight
        ? { id: node.dataset.messageId, top, first: firstRowId() }
        : null;
  }
  return null;
}
export function captureUi() {
  const active = document.activeElement;
  let focusKey = null;
  let focusIndex = 0;
  let summaryKey = null;
  const inDetail = Boolean(active?.closest?.(".detail-pane"));
  if (active && active !== document.body) {
    focusKey = active.dataset?.focusKey ?? null;
    if (focusKey) focusIndex = keyed(focusKey).indexOf(active);
    if (active.tagName === "SUMMARY")
      summaryKey = active.parentElement?.dataset.key ?? null;
  }
  return {
    active,
    focusKey,
    focusIndex,
    summaryKey,
    inDetail,
    x: window.scrollX,
    y: window.scrollY,
    row: rowInView(),
    open: new Set(
      [...document.querySelectorAll("details[open][data-key]")].map(
        (node) => node.dataset.key,
      ),
    ),
    scroll: new Map(
      [...document.querySelectorAll("[data-scroll-key]")].map((node) => [
        node.dataset.scrollKey,
        [node.scrollLeft, node.scrollTop],
      ]),
    ),
  };
}
export function restoreUi(ui) {
  for (const node of document.querySelectorAll("details[data-key]"))
    node.open = ui.open.has(node.dataset.key);
  for (const node of document.querySelectorAll("[data-scroll-key]")) {
    const position = ui.scroll.get(node.dataset.scrollKey);
    if (position) [node.scrollLeft, node.scrollTop] = position;
  }
  if (ui.active && !ui.active.isConnected) {
    const view = activeView();
    let target = null;
    if (ui.focusKey) {
      // Keys are not guaranteed unique (the same agent is linked from several
      // task cards), so return to the one at the same position; every match
      // leads to the same place.
      const matches = keyed(ui.focusKey);
      target = matches[ui.focusIndex] ?? matches.at(-1) ?? null;
    } else if (ui.summaryKey)
      target = view.querySelector(
        `details[data-key="${CSS.escape(ui.summaryKey)}"] > summary`,
      );
    // A decision that was answered takes its buttons with it: go on to the next.
    if (!target && ui.focusKey?.startsWith("control:"))
      target = view?.querySelector(
        '.decision-block [data-focus-key^="control:"]',
      );
    // What was focused is gone (a row that left the list, a button that did its
    // work): go to the nearest heading rather than to the top of the document.
    if (!target && ui.inDetail)
      target = view?.querySelector("[data-focus-key='detail-heading']");
    (target ?? $("view-title")).focus({ preventScroll: true });
  }
  window.scrollTo(ui.x, ui.y);
  if (!ui.row || ui.row.first === firstRowId()) return;
  const row = activeView()?.querySelector(
    `[data-message-id="${CSS.escape(ui.row.id)}"]`,
  );
  const rect = row?.getBoundingClientRect();
  if (rect?.height) window.scrollBy(0, rect.top - ui.row.top);
}
