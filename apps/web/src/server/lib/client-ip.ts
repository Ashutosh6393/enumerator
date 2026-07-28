/**
 * The single reader of the client IP header (ADR-015). Vercel overwrites
 * `x-forwarded-for` at its edge and does not forward external IPs, which is
 * what makes this value trustworthy rather than a client claim.
 *
 * Do NOT read `x-vercel-forwarded-for` instead — despite the name, it is the
 * header Vercel leaves untouched when a proxy sits in front, so it can carry
 * an attacker-controlled value. "Hardening" onto it reopens the spoofing path
 * ADR-015 closes.
 *
 * This trust is host-specific: off Vercel this value is forgeable and
 * ADR-015 must be superseded before this accessor can be relied on.
 */
export function clientIp(headers: Headers): string {
  return ((headers.get("x-forwarded-for") ?? "").split(",")[0] ?? "").trim();
}
