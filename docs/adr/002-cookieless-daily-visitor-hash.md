# ADR-002: Identify visitors with a rotating daily hash, not a cookie

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.2, §17.1

## Context

When two pageviews arrive, we need to know whether they came from the same person.
Sessions, bounce rate, and new-versus-returning all depend on the answer.

The constraint that shaped this is legal, not technical. Storing an identifier on a
visitor's device for analytics requires consent under GDPR, and India's Digital Personal
Data Protection Act applies to us directly. Consent means a banner, a consent management
system, and stored proof — a large amount of work that also *reduces* the data, because
visitors who decline become invisible. We would be paying in engineering effort and in
data quality simultaneously.

This decision also had to settle a question the design doc left open (§17.1): what can
"returning visitor" and "retention" honestly mean without stable cross-day identity.

## Alternatives

1. **A cookie** — a random ID in browser storage, read back on later visits. What Google
   Analytics does. Exact new-versus-returning and true long-term retention, because the
   same person keeps the same ID for months. Costs a consent banner, a consent system, and
   the visitors who decline.
2. **A server-built daily hash** — store nothing on the device; derive an ID from what we
   already receive, with a secret that rotates every 24 hours:

   ```
   visitor_hash = hash(daily_salt + ip_address + user_agent + site_id)
   ```

   No device identifier, and once the salt rotates yesterday's hashes cannot be recreated
   or matched to today's, so nothing links to a person over time. This is the legal basis
   Plausible and Fathom operate on. Accurate within a day; blind across days. Two people on
   the same office network and phone model can collide into one hash.
3. **Rolling window of N days of salts** (§17.1 option B) — keep the last N salts and try
   each when hashing, recovering up to N days of matching. But an identifier stable for 30
   days *is* a 30-day tracking identifier in substance; the anonymity argument weakens as N
   grows and the no-banner justification goes with it.
4. **Opt-in cookie mode** (§17.1 option C) — customers who need real retention enable
   cookies and run their own banner. Doubles the identity code path and the legal surface.

## Decision

**Alternative 2: the rotating daily hash**, with a **two-day salt window** used for one
narrow purpose only — joining a visit that crosses midnight, so a session starting at 23:50
is not recorded as two sessions. This is the smallest possible step toward alternative 3,
and it is what Plausible does.

The IP address is used to compute the hash and to resolve a country, then discarded. It is
never written anywhere.

**On what we show (settling §17.1):** we take option A. We do **not** offer cohort
retention. The dashboard shows returning visitors *within a day*, and a unique-visitors-
per-day trend line labelled as daily uniques rather than distinct people over the period.

Alternative 2 beat alternative 1 because the consent cost buys accuracy we can mostly live
without, while costing data we cannot recover. Alternatives 3 and 4 were rejected because
both trade away the one thing that makes this product's privacy claim defensible, in
exchange for a metric nobody has yet asked for.

## Tradeoffs

- **Exact multi-day identity is gone, deliberately.** "Returning visitor" is accurate within
  a day and unknowable beyond it. True retention — of the people who visited on day one,
  how many came back on day seven — **cannot be calculated**, because it needs the stable
  identity we destroyed on purpose.
- The metric originally requested as "retention time" becomes "average time on site" plus
  "same-day returning visitors". The product must say so plainly rather than showing a
  number that looks like retention and is not.
- Hash collisions between visitors sharing a network and a device model slightly undercount
  visitors. Rare, and accepted.

## Consequences

- **No consent banner is required**, which is the entire justification for this design. That
  position holds only while [ADR-011](011-better-auth-tenant-isolation.md)'s data rules hold
  too: if any future feature stores an IP, a cookie, a device ID, or a full URL, the legal
  position changes and the feature needs a review, not a quiet addition.
- The salt never leaves the server, is never written to disk beyond its own table, and is
  never included in any export.
- A daily maintenance job must generate today's salt and delete anything older than
  yesterday. See [ADR-010](010-partitioned-raw-events-retention.md).
- **Sessions cannot cross midnight** except via the two-day salt window. This constrains
  [ADR-007](007-sessionisation-heartbeat-pings.md).
- **Visitor counts are not summable across days.** The same person on Monday and Tuesday is
  two rows and one person, and we cannot deduplicate them. Every dashboard tile and every
  rollup read must respect this — see [ADR-006](006-rollups-with-retained-raw-events.md).
- The dashboard cannot have a retention tile. Decide tile inventory with this in hand.

## Testing seams

- Hash construction is a pure function of (salt, IP, user agent, site ID) — test at the unit
  level, including that the same inputs with different salts produce unmatched hashes.
- Salt rotation and the two-day window are testable against the maintenance job with a
  frozen clock. The midnight-spanning session is the case worth an explicit test.

## Out of scope

Cohort retention, cross-device identity, and any opt-in cookie mode. Revisit only if a real
customer asks and is willing to run a banner.
