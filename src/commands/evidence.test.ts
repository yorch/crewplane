import { expect, it } from "vitest";
import { captureProblem } from "./evidence.ts";

const valid = {
  route: "dashboard",
  scenario: "initial",
  step: 0,
  browser: "chromium",
  viewport: { width: 390, height: 844 },
  mime: "image/png",
  outcome: "captured",
  findingIds: [],
  recheckOf: null,
};

it("names the refused capture field and what it takes, never the value", () => {
  expect(captureProblem(valid)).toBeNull();
  expect(captureProblem({ ...valid, scenario: "plans-desk" })).toBe(
    "scenario must be one of initial, interaction, pending, error, success, responsive, finding, recheck",
  );
  for (const [field, value] of [
    ["route", "https://example.invalid/?token=hunter2"],
    ["step", 1000],
    ["browser", "hunter2"],
    ["viewport", { width: 1, height: 1, note: "hunter2" }],
    ["mime", "hunter2"],
    ["outcome", "hunter2"],
    ["findingIds", ["hunter2"]],
    ["recheckOf", undefined],
  ] as const) {
    const problem = captureProblem({ ...valid, [field]: value });
    expect(problem).toMatch(new RegExp(`^${field} must be `));
    expect(problem).not.toContain("hunter2");
  }
  const extra = captureProblem({ ...valid, hunter2: "hunter2" });
  expect(extra).toMatch(/^metadata has a field that is not accepted/);
  expect(extra).not.toContain("hunter2");
  expect(captureProblem(null)).toMatch(/^metadata must be a JSON object/);
});
