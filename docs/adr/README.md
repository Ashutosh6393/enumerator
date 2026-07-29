# Architecture Decision Records

Why things are the way they are. Read before changing an architectural choice.

## When to write one

A decision is significant enough for an ADR if it is **hard to reverse**, **affects more
than one module**, or a future reader would otherwise ask *"why on earth is it like
this?"*

Always required for:

- Adding, swapping, or removing anything in [`tech-stack.yaml`](../../tech-stack.yaml)
- Data model choices that shape future queries
- Introducing or removing a service boundary
- Anything you argued about for more than ten minutes

Not required for: naming, formatting, or anything a linter decides.

## Numbering

`{NNN}-{slug}.md`, zero-padded, sequential, never reused. A spec folder takes the number
of the ADR it implements: ADR `007` → `specs/007-{slug}/`.

## Append-only

ADRs are never rewritten. A decision that changes gets a **new** ADR that supersedes the
old one, and the old one's status becomes `superseded by ADR-{NNN}`.

Keeping the superseded record is the whole point — it's how a future reader learns the
obvious-looking alternative was already tried and why it failed. Deleting it guarantees
someone re-proposes it.

## Template

```markdown
# ADR-{NNN}: {Title}

- **Date:** {YYYY-MM-DD}
- **Status:** proposed | accepted | superseded by ADR-{NNN}
- **Deciders:** {who}

## Context

{What situation forced a decision. Constraints in play. What we knew at the time —
not what we know now.}

## Alternatives

1. **{Option}** — {pros} / {cons}
2. **{Option}** — {pros} / {cons}

## Decision

{What we chose, and why it beat the alternatives.}

## Tradeoffs

{What we knowingly gave up. If this section is empty, you haven't found the cost yet.}

## Consequences

{What this now requires, enables, or forecloses. Migration needs. New obligations.}
```

## Index

<!-- Add each ADR here as it lands. -->

| # | Title | Status | Date |
|---|---|---|---|
| [001](001-own-site-only-analytics.md) | Analytics for sites the user owns, not arbitrary URLs | accepted | 2026-07-27 |
| [002](002-cookieless-daily-visitor-hash.md) | Identify visitors with a rotating daily hash, not a cookie | accepted | 2026-07-27 |
| [003](003-postgres-now-clickhouse-later.md) | Build on Postgres now, in a shape that can move to ClickHouse later | accepted | 2026-07-27 |
| [004](004-buffered-ingest-via-redis.md) | Buffer events in Redis and write to Postgres in batches | accepted | 2026-07-27 |
| [005](005-single-app-thin-ingest-route.md) | One application for now, with a thin ingest route that imports nothing | accepted | 2026-07-27 |
| [006](006-rollups-with-retained-raw-events.md) | Serve the dashboard from pre-calculated rollups, and keep the raw events too | accepted | 2026-07-27 |
| [007](007-sessionisation-heartbeat-pings.md) | Reconstruct sessions server-side on a 30-minute gap, and measure time with heartbeat pings | accepted | 2026-07-27 |
| [008](008-public-site-id-origin-check.md) | Attribute events with a public site ID, defended by origin checking and rate limits | accepted | 2026-07-27 |
| [009](009-flag-bots-never-drop.md) | Detect bots with a user-agent list and basic signals, and flag them rather than drop them | accepted | 2026-07-27 |
| [010](010-partitioned-raw-events-retention.md) | Partition raw events by day and drop partitions after 60 days | accepted | 2026-07-27 |
| [011](011-better-auth-tenant-isolation.md) | Use Better Auth with our own Postgres, and enforce tenant isolation through one resolver | accepted | 2026-07-27 |
| [012](012-defer-custom-events-cut-share-count.md) | Defer custom events to a later version, and cut share count entirely | accepted | 2026-07-27 |
| [013](013-hybrid-read-path-freshness.md) | Serve history from rollups, today from raw events, and "right now" from Redis | accepted | 2026-07-27 |
| [014](014-ioredis-as-the-redis-client.md) | Use ioredis as the Redis client | accepted | 2026-07-27 |
| [015](015-vercel-hosting-trusted-client-ip.md) | Vercel as the deploy target, and the trusted client IP | accepted | 2026-07-28 |
| [016](016-fly-machines-for-the-worker.md) | Run the worker as a persistent Fly Machine | accepted | 2026-07-30 |

ADRs 001–013 derive from `docs/system-design.md` §6 and were written together, so they share a
date. Each cites its source sections and is independently supersedable.

ADRs 014–016 came later, each from a gap found while building step 1 rather than while designing
it. The stack named Redis but never named the client (014); ADR-002 hashed the client IP but never
said where the route reads it from (015); ADR-004 required a worker but never said where it runs
(016). Expect more of these — a spec is where an unstated decision surfaces, and the pattern is
that the gap is found by the task that trips over it, not by review.

## Build order

An ADR records *what we decided*, not *when to build it*. This is the order, from
`docs/system-design.md` §16. **Start at step 1.**

The order is chosen so the **riskiest and least familiar parts come first, not the most
visible ones.** Steps 1–4 are the interesting engineering. Steps 5–6 are ordinary web
development. If motivation runs out, it runs out after the hard part is already working.

| Step | Build | Primary ADR | Also touches |
|---|---|---|---|
| 1 | **Prove the pipe** — hardcoded site ID, script on a real page, ingest route, Redis, worker, one row landing in storage. No login, no dashboard, no sessions. | [004](004-buffered-ingest-via-redis.md) | [005](005-single-app-thin-ingest-route.md), [002](002-cookieless-daily-visitor-hash.md) |
| 2 | **The script, properly** — pings, visibility handling, `sendBeacon`, SPA navigation | [007](007-sessionisation-heartbeat-pings.md) | |
| 3 | **Sessions** — the 30-minute rule, durations from pings | [007](007-sessionisation-heartbeat-pings.md) | [002](002-cookieless-daily-visitor-hash.md) |
| 4 | **Rollups** — sessions into daily summaries | [006](006-rollups-with-retained-raw-events.md) | |
| 5 | **Accounts and sites** — auth, registration, origin check, ownership resolver | [011](011-better-auth-tenant-isolation.md) | [008](008-public-site-id-origin-check.md) |
| 6 | **The dashboard** — summary tiles, timeseries, top pages | [013](013-hybrid-read-path-freshness.md) | [006](006-rollups-with-retained-raw-events.md) |
| 7 | **Realtime** — the Redis set and "visitors right now" | [013](013-hybrid-read-path-freshness.md) | |
| 8 | **Retention** — partitioning, maintenance job, salt rotation | [010](010-partitioned-raw-events-retention.md) | [002](002-cookieless-daily-visitor-hash.md) |
| 9 | **Bots** — user agent list, basic checks, the flag, exclusion from rollups | [009](009-flag-bots-never-drop.md) | |

**Not in the build order, and correctly so:** [001](001-own-site-only-analytics.md) and
[003](003-postgres-now-clickhouse-later.md) are framing decisions with nothing to implement,
and [012](012-defer-custom-events-cut-share-count.md) is a decision *not* to build something.
Do not go looking for a step that implements them.

### Two things that bite if the order is followed naively

**The raw events table is created at step 1 but not partitioned until step 8.** Partitioning
forces the primary key to include the timestamp ([ADR-010](010-partitioned-raw-events-retention.md)),
so **use the composite key from step 1** even while the table is still unpartitioned.
Otherwise step 8 becomes a key migration on the largest table in the system. Deciding this at
step 1 costs nothing; discovering it at step 8 costs a migration.

**Bots come last, at step 9.** Everything built before it is measured on unfiltered data, so
the numbers during development include crawler traffic. That is fine — bots are flagged, not
dropped, so a backfill fixes history — but do not spend time debugging a bounce rate that
looks wrong before step 9 exists.

Each step produces something checkable. Step 1 is the one that proves the whole idea works,
and it is the one that is tempting to skip in favour of building screens.
