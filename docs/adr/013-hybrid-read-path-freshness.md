# ADR-013: Serve history from rollups, today from raw events, and "right now" from Redis

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.12, §10.2

## Context

Choosing pre-calculated summaries in [ADR-006](006-rollups-with-retained-raw-events.md) created
a problem it deliberately deferred: summaries are only current as of the last job run. If the
rollup runs hourly and someone opens their dashboard, today looks empty or stale — and the
product feels broken even though it is working exactly as designed.

This matters more than it sounds. An analytics tool that appears not to be collecting is
indistinguishable, to the person looking at it, from one that actually is not.

## Alternatives

1. **Summaries only** — free, and honest if labelled "updates hourly". Today's data lags by up
   to one job interval. The dashboard feels dead, which is the failure mode above.
2. **Summaries for past days, live query for today** — history is instant, today is accurate to
   the second. The two have to be combined without double counting, which is fiddly.
3. **Push live updates to the browser** — a counter ticking upward as events arrive. Needs
   websockets, connection management, and real complexity, for not much real value.

## Decision

**Alternative 2, plus one cheap live number.**

- Anything **before today** comes from the summary tables. Fast, and it never changes.
- **Today** comes from a live query against sessions and any raw events not yet sessionised.
  That is one day of data, small enough to aggregate on demand, and only recent partitions get
  touched ([ADR-010](010-partitioned-raw-events-retention.md)).
- The two are **combined in the query layer** before being returned.
- Separately, a **"visitors right now"** number comes straight from Redis. Every event already
  passes through Redis ([ADR-004](004-buffered-ingest-via-redis.md)), so we keep a set of
  visitor hashes seen in the last five minutes with a short expiry. Reading its size is a single
  fast operation.
- The historical portion is cached for a few minutes. Yesterday and earlier never change.

Alternative 3 was rejected on cost-to-value: the realtime number from Redis is nearly free and
does most of the work of making the product feel alive, without any connection management.

Splitting data into a slow-but-complete batch layer and a fast-but-recent live layer and
combining them at read time is a standard architecture with a name — Lambda architecture. Ours
is small, but it is the same idea.

## Tradeoffs

**Simplicity at the seam, and this is a real cost rather than a nominal one.** Combining
"history from summaries" with "today from raw" is exactly where an off-by-one error double
counts or loses a chunk of today, especially around the boundary and across time zones. Budget
debugging time for it.

We also now have two code paths producing what must be identical metric definitions. If the live
"today" query and the rollup job disagree about, say, how a bounce is counted, the dashboard
shows a discontinuity at midnight that will look like a data bug and be neither.

## Consequences

- **The range split and both sides of the query must use the same timezone** — the site's own,
  from [ADR-011](011-better-auth-tenant-isolation.md) — and the split must be exclusive on one
  side. If the split uses UTC while the summary read uses the site timezone, some hours are
  counted twice and others are missed.
- **Sums add; averages do not.** Averages must be recalculated from the combined totals rather
  than averaged together, for the reason in
  [ADR-006](006-rollups-with-retained-raw-events.md). This applies at the combine step as much
  as at the rollup step.
- Today's numbers include up to ten minutes of un-sessionised events
  ([ADR-007](007-sessionisation-heartbeat-pings.md)), so bounce rate and time on site for today
  are approximate in a way that history is not. Decide whether the UI says so.
- The realtime set is populated by the ingest worker and expires on its own — no cleanup job.
- Redis being down takes out the realtime number but not the dashboard.
- Metric definitions must live in one place shared by both paths, or they will drift.

## Testing seams

**The boundary is worth an explicit test with a site set to a non-UTC timezone.** That single
test is the highest-value one in this ADR — seed events either side of that site's local
midnight and assert the 30-day total equals the sum of its parts with nothing double counted or
dropped.

A second seam: run the same date range twice, once with today's rollup already computed and once
without, and assert both produce the same totals. That catches definition drift between the two
paths.

## Proposed slices

1. Read history from rollups for a date range.
2. Live "today" aggregate.
3. The combine step, with the timezone boundary test.
4. Realtime visitors from Redis.

## Open question carried forward

**What does "today" mean for a customer with worldwide visitors?** (§17.4) Rollups use the site's
timezone, which is probably their working day and probably what they expect. Confirm with the
first real user rather than guessing.
