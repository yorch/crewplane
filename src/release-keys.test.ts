import { afterEach, expect, it, vi } from "vitest";
import keyFile from "../release-keys.json" with { type: "json" };
import { embeddedReleaseTrust } from "./release-keys.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("trusts the bundled key file, also when the override is empty", () => {
  for (const override of [undefined, ""]) {
    vi.stubEnv("CREWPLANE_TEST_RELEASE_KEYS", override);
    const trust = embeddedReleaseTrust();
    expect(trust.keys).toEqual(keyFile.keys);
    expect(trust.signedSince).toBe(keyFile.signedSince);
  }
});

it("lets a test override replace the list, and refuses a broken override", () => {
  const publicKey = Buffer.alloc(32, 7).toString("base64");
  vi.stubEnv(
    "CREWPLANE_TEST_RELEASE_KEYS",
    JSON.stringify({
      signedSince: "v1.2.3",
      keys: [{ id: "test", publicKey }],
    }),
  );
  expect(embeddedReleaseTrust()).toEqual({
    signedSince: "v1.2.3",
    keys: [{ id: "test", publicKey }],
  });
  vi.stubEnv("CREWPLANE_TEST_RELEASE_KEYS", "not json");
  expect(() => embeddedReleaseTrust()).toThrow(SyntaxError);
});
