// Renders scripts/og.html to public/og.png, the 1200x630 link preview.
// PNG because several link preview services do not accept WebP or SVG.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    colorScheme: "light",
  });
  await page.goto(pathToFileURL(join(import.meta.dir, "og.html")).href);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(import.meta.dir, "../public/og.png"),
  });
} finally {
  await browser.close();
}
