import { expect, it } from "vitest";
import { firstLine } from "./dom.js";

it("marks a shortened first line and leaves a whole one alone", () => {
  expect(firstLine("short\nsecond line")).toBe("short");
  const cut = String(firstLine("word ".repeat(100)));
  expect(cut.endsWith("…")).toBe(true);
  expect(cut.length).toBeLessThan(200);
});
