# ADR-004: Buffer events in Redis and write to Postgres in batches

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.4, §9.2, §9.3, §12

## Context

When an event arrives from a visitor's browser, we either write it to the database
immediately or hold it somewhere first. This is the single most important structural
decision in the system, because it determines whether event collection can be affected by
anything else going wrong.

The characteristics that forced it: ingest handles the highest request volume in the system
and does the least work per request; the visitor has already moved on by the time we could
retry; and one row at a time is the worst way to write to any analytics store.

Redis is already approved in `tech-stack.yaml` for caching, rate limiting, and queue
backing, so this costs no new dependency.

## Alternatives

1. **Write straight to the database** — receive, `INSERT`, respond. Simplest possible thing,
   no extra services. But it ties the speed of collection to the health of the database: a
   slow query elsewhere makes collection slow, and slow collection means the browser request
   hangs and events are dropped. Single-row writes are the worst case for the store. And if
   the database is briefly unavailable the event is simply gone — there is no second chance.
2. **Buffer in memory, write in batches** — receive, push onto a fast in-memory list,
   respond immediately; a separate worker drains the list in groups of ~100 and writes them
   in one statement. Receiving stays under a millisecond and never touches Postgres. Spikes
   are absorbed by the buffer instead of hitting the database as a wall of individual
   writes. A database problem grows the queue and the worker retries. Costs one more process
   to run, and an in-memory buffer can lose a few seconds of events if it restarts.

## Decision

**Alternative 2, with Redis as the buffer.**

The write path is: ingest route validates and pushes to a Redis list, returning 204
immediately; a worker loop moves up to 100 events from the queue list to a *processing* list
atomically, bulk-inserts them in one statement, then clears the processing entries.

Using a processing list rather than popping straight off the queue is what makes this
**at-least-once** delivery: if the worker dies mid-batch, the events are still in the
processing list and the next run retries them. At-least-once means duplicates are possible,
which is why the browser generates an `event_id` and the insert ignores conflicts on it.
Popping and hoping loses whatever was in flight.

Every serious analytics pipeline has these three parts — something that accepts events
quickly, something that holds them, something that writes them in batches. Ours are a web
route, a Redis list, and a worker. A large system uses an edge service, Kafka, and a
ClickHouse consumer. Same three boxes; see [ADR-003](003-postgres-now-clickhouse-later.md).

## Tradeoffs

**Durability of the buffer itself.** Redis holds events in memory. If the Redis process
dies, whatever had not yet been written is lost. This is the one true data-loss window in
the design, and it is precisely what Kafka exists to solve by writing to disk and tracking
each consumer's position. We accept a small window of possible loss in exchange for not
running Kafka.

We also accept one more process to deploy and monitor, and a pipeline that is harder to
reason about than a direct insert when debugging a missing event.

## Consequences

- **Ingest always returns 204, even for rejected events**, with no body. Telling a potential
  abuser which forged events were accepted is free information for them, and the browser has
  nothing useful to do with an error.
- **Duplicate writes must be harmless.** The browser generates the event ID and the bulk
  insert ignores conflicts on it. Without this, retries corrupt counts. This constrains the
  raw event key in [ADR-010](010-partitioned-raw-events-retention.md).
- **Queue depth is the primary health signal.** A growing queue means the worker is behind
  or dead and is the earliest visible sign that something is wrong. Alert on it.
- On worker failure the retry uses a growing delay; on Postgres being down, ingest keeps
  accepting, which is the entire point of the buffer.
- The worker also populates the five-minute `online` set used by the realtime number in
  [ADR-013](013-hybrid-read-path-freshness.md).
- Redis being down is the one failure where events are genuinely lost. Ingest must still
  return 204 so customer sites are never affected, and it must alert immediately.

## Testing seams

- The worker's drain-and-insert cycle is the seam: test it against a real Redis and a real
  test database, asserting that a batch replayed twice produces one set of rows.
- Simulate a mid-batch crash by leaving entries in the processing list and running the
  worker again — the events should land exactly once.

## Proposed slices

1. Ingest route accepting an event and pushing to Redis.
2. Worker draining to `raw_events` with conflict-ignoring bulk insert.
3. Processing-list retry semantics and queue-depth alerting.
