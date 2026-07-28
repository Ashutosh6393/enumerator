/**
 * Compares a request's Origin header against a site's registered domain
 * (design.md, T-11). Browsers send Origin in several equivalent forms —
 * with or without a scheme, with or without a trailing slash, with an
 * explicit port — so a straight string comparison would reject legitimate
 * requests. This strips scheme, path, and port down to a bare host before
 * comparing.
 *
 * Only a "www." prefix is stripped, and only stripped, not any subdomain in
 * general: "www.x.com" matches "x.com", but "a.x.com" does not — a bare
 * subdomain is a different origin (see T-13, next cycle).
 */
export function originMatches(
  origin: string | undefined,
  registeredDomain: string,
): boolean {
  if (!origin) return false;

  const host = (
    (origin.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").split("/")[0] ?? "") // drop scheme, then any path
      .split(":")[0] ?? "" // drop an explicit port
  ).toLowerCase();

  const normalizedHost = host.startsWith("www.") ? host.slice(4) : host;

  return normalizedHost === registeredDomain.toLowerCase();
}
