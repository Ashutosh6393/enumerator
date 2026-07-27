# ADR-003: Build on Postgres now, in a shape that can move to ClickHouse later

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.3, §13, §15

## Context

Analytics is a write-heavy workload with heavy aggregate reads. Every pageview is a write.
Every dashboard load is a "add up thousands of rows and group them" read. Row-oriented
databases like Postgres are built for a different shape of work — many small reads and
updates of individual rows. Column-oriented databases like ClickHouse are built for exactly
our shape and are perhaps a hundred times faster at it.

So the question was whether to design for a few thousand events a day or a few hundred
million, and the answer determines the entire infrastructure bill and learning curve before
the first useful screen exists.

Postgres is already the approved engine in `tech-stack.yaml`, so choosing it costs no new
dependency. Choosing ClickHouse would require an ADR to add it and months of unfamiliar
operational work.

## Alternatives

1. **Build for small — Postgres only** — simple, cheap, one thing to run, already on the
   approved stack. Falls over somewhere around a few million rows per day.
2. **Build for large — ClickHouse, Kafka, a separate ingest tier** — correct at scale from
   day one. Costs months of infrastructure work, real hosting bills, and a lot of
   operational knowledge, all spent before there is a single user to learn from.
3. **Build for small, but lay the pipeline out in the shape a large system uses** — Postgres
   today, with each stage of the pipeline replaceable individually.

## Decision

**Alternative 3.** Postgres for everything in version one, but with the pipeline arranged as
the same sequence of stages a large system uses — accept, buffer, batch-store, sessionise,
summarise, serve — so each box can be swapped without redrawing the diagram.

Alternative 3 beat alternative 1 because the extra cost is close to zero: arranging the
stages properly is a design choice, not extra code. It beat alternative 2 because guessing
at scale requirements with no users is how a solo project spends its entire budget on
infrastructure and ships nothing.

The documented growth path, each step independently triggered:

| Step | Replace | Trigger |
|---|---|---|
| 1 | Split ingest into its own service | A spike makes the dashboard slow |
| 2 | Redis → Kafka | A few seconds of restart loss stops being acceptable |
| 3 | Postgres → ClickHouse for events | ~1M pageviews/day, or rollup queries slow |
| 4 | Rollup job → materialised views | Once on ClickHouse |
| 5 | Session builder → stream processing | 10-minute session latency too slow |
| 6 | Retention cron → TTL rules | Once on ClickHouse |

Accounts and sites stay in Postgres permanently. That data is small and relational.

## Tradeoffs

The system will need real work to handle serious traffic. We are choosing to do that work
later, with a live system to learn from, instead of guessing now. If the product succeeds
quickly, we will be doing migration work under load rather than at leisure — that is the
bet, taken knowingly.

Capacity, roughly, at ~200 bytes/row and ~8 pings per session:

| Scenario | Pageviews/day | Events/day | Raw at 60 days |
|---|---|---|---|
| Own sites | 500 | ~2,000 | 24 MB |
| A few small sites | 10,000 | ~40,000 | 480 MB |
| A busy site | 100,000 | ~400,000 | 4.8 GB |
| Serious traffic | 1,000,000 | ~4,000,000 | 48 GB |

Postgres handles the first three comfortably. The last row is where this design stops being
appropriate — roughly two orders of magnitude above where the product starts.

## Consequences

- No new dependency and no `tech-stack.yaml` change. Postgres on Neon with Prisma is
  already approved.
- **Every stage boundary must stay clean enough to be a swap rather than a rewrite.** This
  is what [ADR-004](004-buffered-ingest-via-redis.md) and
  [ADR-005](005-single-app-thin-ingest-route.md) exist to protect.
- Rollup tables stay tiny regardless of scale — a site with 500 pages produces ~500 rows a
  day, a few megabytes a year — so keeping them forever costs nothing. See
  [ADR-006](006-rollups-with-retained-raw-events.md).
- We should track table sizes and queue depth from day one, so the trigger for each growth
  step is observed rather than guessed.

## Note on the ORM

`tech-stack.yaml` mandates Prisma, and the raw event table needs daily range partitioning,
`create table … partition of`, and conflict-ignoring bulk inserts — none of which Prisma
models. This is resolved by a narrow raw-SQL exception scoped to the events pipeline and
confined to the repository layer; see
[ADR-010](010-partitioned-raw-events-retention.md).

Worth noting for growth step 3: that same exception is where the ClickHouse migration will
land. The parts of the schema Prisma owns — accounts, sites, rollups — are exactly the parts
that stay in Postgres permanently.

## Out of scope

Handling millions of events per day in version one. The design leaves room; it is not tuned
for it.
