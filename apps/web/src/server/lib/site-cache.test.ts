import { describe, expect, test } from "bun:test";
import { env } from "./env";
import { resolveSite } from "./site-cache";

// T-10 (unit half) — the integration half (POST → 204, queue unchanged) is
// task 10's job, once resolveSite is wired into the route. This cycle covers
// the seam in isolation: today it is backed by env (ADR-011, build step 5
// defers the real `sites` table), so a known site is whatever SITE_ID/
// EXPECTED_ORIGIN hold in env, sourced from `env` rather than hard-coded so
// this test doesn't drift from the fixture.
describe("resolveSite", () => {
  test("resolves the site registered in env, carrying its bare registered domain", () => {
    const site = resolveSite(env.SITE_ID);

    expect(site).toBeDefined();
    // registeredDomain is the bare host (no scheme, no port, no trailing
    // slash) — derived once at module load, not per-request in the route.
    expect(site?.registeredDomain).toBe(new URL(env.EXPECTED_ORIGIN).hostname);
  });

  // T-10 (unit half) — unknown site ID is dropped: the seam must return
  // something falsy so a caller (task 10's route) can tell "unknown" apart
  // from "known but somehow origin-less" without extra branching.
  test("does not resolve a site ID that is not the one registered in env", () => {
    expect(resolveSite("some-other-site-id")).toBeUndefined();
  });

  // Edge case from design.md's boundary-input list: an empty site ID must
  // never accidentally resolve, e.g. via a loose truthy/falsy comparison.
  test("does not resolve an empty string site ID", () => {
    expect(resolveSite("")).toBeUndefined();
  });
});
