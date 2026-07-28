import { z } from "zod";

/**
 * Server environment, parsed once at import time so a missing or malformed
 * value fails the process at boot rather than on the first request.
 *
 * Non-responsibilities: this module does not read `.env` files (Next.js
 * already loads them) and it never logs a parsed value — `DAILY_SALT` is a
 * secret, and `.claude/rules/security.md` forbids echoing one to output.
 */
const EnvSchema = z.object({
  REDIS_URL: z.string().min(1),

  // ADR-002. Rotated daily by the maintenance job in build step 8; until that
  // exists it comes from env and is read through getDailySalt() below.
  DAILY_SALT: z.string().min(1),

  // ADR-011 defers the `sites` table to build step 5, so the single site we
  // accept events for, and the origin it is allowed to post from, come from
  // env at this step.
  SITE_ID: z.string().min(1),
  // Validated as a real URL (protocol only — no hostname restriction, since
  // that would reject "http://localhost" used in development) at boot, so a
  // bare domain fails the process at startup instead of throwing inside the
  // route's try/catch, where it would be silently turned into a 204.
  EXPECTED_ORIGIN: z.url({ protocol: /^https?$/ }),

  // Starting numbers (600/min per site, 120/min per IP), tunable via env
  // without a code change. Neither design.md nor ADR-008 states a figure,
  // which is why these carry defaults rather than being required.
  RATE_LIMIT_PER_SITE: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_PER_IP: z.coerce.number().int().positive().default(120),
});

export const env = EnvSchema.parse(process.env);

/**
 * The one accessor for today's salt.
 *
 * ADR-002 puts the salt in its own table; ADR-005 forbids the ingest route
 * from touching Postgres on the request path. Those reconcile only if the
 * salt is published to Redis by a server-side process and read from there.
 * That process does not exist yet, so the value comes from env — and it is
 * read through this function so build step 8 swaps the source without
 * touching the hash or the route.
 */
export function getDailySalt(): string {
  return env.DAILY_SALT;
}
