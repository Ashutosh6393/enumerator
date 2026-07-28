# ADR-010: Partition raw events by day and drop partitions after 60 days

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.13, §8.2, §9.6, §12

## Context

The heartbeat pings from [ADR-007](007-sessionisation-heartbeat-pings.md) mean event volume is
roughly 8–10× pageview volume. A site with 10,000 pageviews a day produces something like
80,000–100,000 rows a day. Across several sites over several months the raw table reaches tens
of millions of rows. It is also the table that both the live "today" query and the session
builder read from, so its size directly affects two hot paths.

**The insight that makes this manageable:** raw events are only valuable for a short window.
They are needed to calculate today's numbers, to build sessions, and to rebuild a summary if we
find a bug. After a couple of months the summaries are the permanent record
([ADR-006](006-rollups-with-retained-raw-events.md)) and the raw rows are dead weight.

## Alternatives

Retention itself was not really contested — keep summaries forever (one row per page per day is
tiny), keep raw events for roughly 60 days. The real question was **how to remove them**.

1. **A nightly bulk delete** — `delete from raw_events where ts < now() - interval '60 days'`.
   The obvious answer, and a trap. In Postgres a deleted row is not immediately removed from
   disk; it is marked dead and cleaned up later by autovacuum. Deleting millions of rows at once
   creates millions of dead rows, bloats the table, and hands autovacuum a large amount of work
   competing with live traffic. **The table can end up bigger and slower after the delete than
   before.**
2. **Partitioning by day** — physically split one logical table into many smaller ones, one per
   day, with Postgres routing rows automatically. Removing old data becomes dropping an entire
   day's table, which is instant, because it is a catalog change rather than row-by-row work. No
   dead rows, no cleanup.

## Decision

**Partition the raw events table by day, keep 60 days, and drop expired partitions on a
schedule.** A daily maintenance job creates partitions **seven days ahead**, drops expired ones,
rotates the daily salt ([ADR-002](002-cookieless-daily-visitor-hash.md)), and logs table sizes
and queue depth for capacity tracking.

Two side benefits fall out for free: queries with a date filter only read the partitions they
need, so both the "today" query and the session builder get faster; and each partition's indexes
stay small.

One schema consequence is forced rather than chosen: **Postgres requires the partition key to be
part of the primary key**, so the raw event key is the composite of the browser-generated event
ID and the server receive timestamp, not the event ID alone. The event ID is what makes the
at-least-once retries in [ADR-004](004-buffered-ingest-via-redis.md) harmless.

## Tradeoffs

**One more moving part with a known and unforgiving failure mode: tomorrow's partition must
exist before tomorrow's first event arrives, or inserts fail outright.** This is the worst
failure in the entire system — not degraded, not stale, but total loss of collection.

Creating seven days ahead rather than one is the mitigation: a single failed maintenance run
does not break inserts, and there is a week of slack to notice. Alert if fewer than three future
partitions exist.

We also give up the ability to answer questions about data older than 60 days from raw events.
Any metric we might want retroactively must either already be in a rollup or be recomputed
within the window.

## Consequences

- **Raw events older than 60 days are gone permanently.** Any new metric idea can only be
  backfilled across the retention window. This is the practical limit on
  [ADR-006](006-rollups-with-retained-raw-events.md)'s "we can recalculate anything later".
- The maintenance job is now load-bearing infrastructure and needs monitoring proportional to
  that, not treated as a housekeeping cron.
- Storage stays bounded and predictable — see the capacity table in
  [ADR-003](003-postgres-now-clickhouse-later.md).
- Growth step 6 replaces this job with declarative TTL rules once on ClickHouse.

## How this is expressed under Prisma

`tech-stack.yaml` mandates Prisma with `prisma migrate`. Three requirements here sit outside
what Prisma can express: the schema language has no `partition by range`, there is no API for
the runtime `create table … partition of` the maintenance job performs, and `createMany` does
not cover conflict-ignoring bulk insert against a partitioned parent with a composite key.

**Decided: a narrow raw-SQL exception for the events pipeline only** (`tech-stack.yaml`
version 3).

- Users, sites, sessions, and the rollup tables stay ordinary Prisma models. The exception
  covers the raw events table and its partitions, nothing else.
- The partitioned table is created by a **hand-written SQL migration** — a *new* migration
  file, so the rule against editing an *applied* migration is untouched.
- Partition DDL and bulk insert go through Prisma's raw query API, keeping one client, one
  connection pool, and one migration history.
- **Raw SQL never leaves the repository layer.**

The alternative considered was a second Postgres driver for the hot path, which is faster but
buys two clients, two pools, and two ways to write a query. Not worth it at this volume.

**The cost, stated plainly: raw SQL is not type-checked.** Everything else in this codebase is
protected by `strict` and by types derived from schemas; these queries are not. That is
precisely why the testing seam below is mandatory rather than nice to have.

## Testing seams

- Partition creation and dropping is testable against a real test database with a frozen clock:
  assert that a run creates seven future partitions, is safe to run twice, and drops only what is
  past the window.
- The failure case deserves an explicit test — inserting into a day with no partition should fail
  loudly, so the alerting is built against observed behaviour rather than assumed behaviour.
- **Every raw SQL statement in this pipeline needs a test against a real test database.** They
  are the only queries in the codebase the type system does not check, so a column rename or a
  key change will not break the build — it will break at runtime, on the highest-volume path.

## Proposed slices

1. Partitioned raw events table and the composite key.
2. Maintenance job: create ahead, drop expired.
3. Monitoring: future-partition count alert, table size logging.
