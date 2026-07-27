# ADR-006: Serve the dashboard from pre-calculated rollups, and keep the raw events too

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.5, §8.4, §9.5

## Context

When an owner opens their dashboard and asks for the last 30 days, we either aggregate the
raw events on the spot or read a summary someone calculated earlier.

The volumes make this concrete. A site with 50,000 pageviews a day has around 1.5 million raw
rows in a 30-day window, and with the heartbeat pings from
[ADR-007](007-sessionisation-heartbeat-pings.md) several times that. Adding those up on every
dashboard load repeats the same work on every refresh, and gets slower forever as the table
grows.

## Alternatives

1. **Query the raw events table every time** — always accurate to the second, no extra tables
   to maintain. Slow at 30 days and getting slower permanently.
2. **Calculate summaries on a schedule** — a job writes rows like "site X, 12 June, /pricing,
   431 views, 88 bounces, 51,200 total seconds". The dashboard reads a few hundred rows
   instead of a million, and stays fast no matter how large the raw table becomes. Costs a
   job, extra tables, and staleness.

## Decision

**Alternative 2 — scheduled summaries — and we keep the raw events as well.**

Keeping both is the part that matters. The summaries serve the dashboard. The raw events let
us calculate a metric we did not think of today, and let us rebuild a summary if we find a
bug in how it was calculated. Delete the raw data and both become impossible forever.

Rollups are split one table per grouping — site/day, site/day/page, site/day/referrer,
site/day/country+device+browser — because mixing groupings into one table means either sparse
columns or double counting.

Two rules that are decisions rather than implementation detail:

- **Store totals, never averages.** Store `total_duration_sec` and `sessions` so an average
  can be computed at read time for any range. Storing a daily average instead and averaging
  those across a month is wrong, because days have different session counts. This is the most
  common rollup mistake there is.
- **Every rollup write is an upsert of a fully recalculated value, never an increment.** The
  job must produce the same result run once or five times. Incrementing looks cheaper but
  means a retry after partial failure double counts, with no way to detect it afterwards.
  Re-runnability is what turns a bug in rollup logic from a disaster into a chore.

Rollups are computed from the `sessions` table, not directly from events, and exclude rows
flagged as bots ([ADR-009](009-flag-bots-never-drop.md)). Day boundaries use the site's own
timezone.

## Tradeoffs

**Freshness.** A summary is only as current as the last job run. If today looks empty the
product feels broken even though it is working as designed. That cost is significant enough
that it gets its own decision — [ADR-013](013-hybrid-read-path-freshness.md).

**Storage.** We pay for the raw events *and* the summaries. Rollups are tiny (a 500-page site
produces ~500 rows a day), so the real cost is the raw table, which is why it has a retention
policy in [ADR-010](010-partitioned-raw-events-retention.md).

**A modelling constraint falls out of this:** bounce rate and time on site cannot be
calculated by adding up individual events, because they are properties of a whole visit. That
forces the sessionisation decision in
[ADR-007](007-sessionisation-heartbeat-pings.md) — rollups read sessions, not events.

## Consequences

- **`visitors` cannot be summed across days.** The same visitor on Monday and Tuesday is two
  rows and one person, and under [ADR-002](002-cookieless-daily-visitor-hash.md) we cannot
  deduplicate them anyway. The dashboard shows unique visitors per day, or labels a multi-day
  figure as the sum of daily uniques. Any tile that adds this column across a range is a bug.
- Every metric needs one written definition, because ambiguity here shows up as numbers that
  do not add up. The definitions in §11.1 of the design doc are the reference.
- A record of what was rolled up and when is needed, so the job knows what to redo and a
  stale dashboard can be diagnosed.
- If the rollup job fails, historical charts go stale but today's live numbers keep working.
  Recovery is re-running it over a date range.

## Testing seams

- The rollup job against a seeded `sessions` table is the main seam: assert that recalculating
  a day twice produces byte-identical rows. That single test proves idempotency, which is the
  property everything else leans on.
- Average-from-totals is a unit-level test: a month with uneven daily session counts must
  produce the correct overall average, not the average of daily averages.

## Proposed slices

1. Rollup tables and the site/day summary.
2. Page, referrer, and tech breakdowns.
3. Re-run and backfill over an arbitrary date range.
