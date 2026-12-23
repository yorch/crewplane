import type { Page } from "@playwright/test";

/** Whether the page fits its window: nothing makes it scroll sideways. */
export const noOverflow = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
