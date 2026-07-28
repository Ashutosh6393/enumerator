import { env } from "./env";

export type Site = {
  registeredDomain: string;
};

// Derived once at module load, not per-request: env.ts has already
// guaranteed EXPECTED_ORIGIN parses as a URL, so this can't throw here.
// Named registeredDomain, not expectedOrigin, because it holds a bare host
// (no scheme, no port) — that's what originMatches() compares against.
const registeredDomain = new URL(env.EXPECTED_ORIGIN).hostname;

/**
 * Resolves a site ID to the site's config. ADR-011 defers the real `sites`
 * table to build step 5, so today there is exactly one site and it is
 * backed by env (see env.ts). This is written as a lookup rather than an
 * inline `siteId === env.SITE_ID` check in the route so that swap is
 * invisible to callers — task 10's route calls resolveSite() either way.
 */
export function resolveSite(siteId: string): Site | undefined {
  if (siteId !== env.SITE_ID) return undefined;

  return { registeredDomain };
}
