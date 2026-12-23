import type { Page } from "@playwright/test";

export const KNOWN_VIEWS = [
  "overview",
  "tasks",
  "agents",
  "messages",
  "runs",
  "relationships",
  "system",
  "setup",
  "usage",
  "evidence",
  "audit",
];

/**
 * Writes the location hash and resolves only once the dashboard has applied
 * that route, including the shell's focus and scroll placement.
 *
 * `window.location.hash = ...` returns at once, but the `hashchange` listener
 * runs on a later task. A test that focuses or types straight after the write
 * can therefore act on the OLD route, and the shell then moves focus (to the
 * view heading, or back to the row that was open) underneath it. Two quick
 * writes also collapse into the last one, so the first view never renders.
 *
 * The shell applies a route and places focus synchronously inside one
 * `hashchange` handler and announces it with a `crewplane-route` event first,
 * so waiting for that event and then two animation frames is a deterministic
 * "route applied and focus settled" signal, not a delay.
 */
export async function gotoRoute(page: Page, hash: string) {
  const target = hash.startsWith("#") ? hash : `#${hash}`;
  await page.evaluate(
    (value) =>
      new Promise<void>((resolve, reject) => {
        if (window.location.hash === value) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          window.removeEventListener("crewplane-route", onRoute);
          reject(new Error(`Route ${value} was never applied`));
        }, 10000);
        const onRoute = () => {
          window.removeEventListener("crewplane-route", onRoute);
          clearTimeout(timer);
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        };
        window.addEventListener("crewplane-route", onRoute);
        window.location.hash = value;
      }),
    target,
  );
  const name = /^#\/([a-z]+)/.exec(target)?.[1] ?? "";
  // An unknown view falls back to the overview.
  const view = KNOWN_VIEWS.includes(name) ? name : "overview";
  await page.waitForFunction(
    (expected) =>
      (
        window as unknown as {
          crewplane?: { route: { view: string } };
        }
      ).crewplane?.route.view === expected,
    view,
  );
}

/**
 * Installs, before the page's own scripts, a counter of the page's data reads.
 *
 * The dashboard repaints the visible view when a read finishes (the first
 * snapshot, then the configuration and control-log reads it triggers, usage
 * and evidence reads when their view opens). A test that locates, marks,
 * measures or clicks a node while such a read is still on its way can have the
 * node replaced under it. "Not loading" is knowable: every `fetch` (except the
 * long-lived live stream) counts from the call until its body has been handed
 * to the app, and the app repaints in the continuation that follows, before
 * the next task. Call it on every page that uses `settleView`.
 */
export async function trackLoads(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __loads: { open: number } };
    w.__loads = { open: 0 };
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : String((input as Request).url ?? input);
      if (url.includes("/api/events")) return nativeFetch(input, init);
      w.__loads.open += 1;
      let response: Response;
      try {
        response = await nativeFetch(input, init);
      } catch (error) {
        w.__loads.open -= 1;
        throw error;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        w.__loads.open -= 1;
      };
      for (const method of ["json", "text", "blob", "arrayBuffer"] as const) {
        const original = response[method].bind(response);
        // biome-ignore lint/suspicious/noExplicitAny: wraps a union of readers
        (response as any)[method] = () => original().finally(release);
      }
      // Evidence is read as a stream: its reader paints when it is done.
      const { body } = response;
      Object.defineProperty(response, "body", {
        get: () => {
          release();
          return body;
        },
      });
      // A response nobody reads (an error path) must not hold the page busy.
      if (!response.ok) release();
      return response;
    }) as typeof window.fetch;
  });
}

/**
 * Waits for the view to stop changing on its own: no data read is on its way
 * (see `trackLoads`; none is assumed when the page does not track), no
 * snapshot refresh is rewriting it and no CSS transition or animation is
 * still running. The check must hold on two consecutive animation frames, so a
 * repaint that a finished read has queued has happened before it passes. Use it
 * instead of a fixed sleep before measuring, marking or clicking.
 */
export async function settleView(page: Page) {
  const settled = () =>
    page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const idle = () =>
            !(window as unknown as { __loads?: { open: number } }).__loads
              ?.open &&
            !document.querySelector("#refresh[aria-busy=true]") &&
            document
              .getAnimations()
              .every((animation) => animation.playState !== "running");
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(idle())),
          );
        }),
    );
  // Not `waitForFunction`: it takes the promise itself for a true answer.
  const deadline = Date.now() + 10000;
  while (!(await settled()))
    if (Date.now() > deadline) throw new Error("The view did not settle");
}
