# ADR-014: Use ioredis as the Redis client

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `specs/004-buffered-ingest/design.md` open questions

## Context

`tech-stack.yaml` has named Redis as the engine since version 2 — for caching, rate limiting,
and the event buffer — and requires "one shared client in `lib/redis.ts`". It has never named
the library that speaks the protocol.

That gap became blocking at build step 1. [ADR-004](004-buffered-ingest-via-redis.md) puts
Redis on the ingest hot path and in the worker's drain loop, which makes the client the most
imported dependency in the system, in both applications. `tech-stack.yaml`'s own rule 4 says a
tool that is not listed gets asked about rather than picked.

## Alternatives

1. **`Bun.redis`, the runtime's built-in client** — zero dependencies, which is the highest
   rung the buy-vs-build ladder in `tech-stack.yaml` can reach for this. It supports the
   commands [ADR-004](004-buffered-ingest-via-redis.md) needs, including `LMOVE`. **The
   disqualifying risk is that it only exists when the process is executing under Bun.** The
   worker is `bun run` and would be fine. `apps/web` is Next.js 16, which runs its own server,
   and whether that server process executes under Bun or shells out to Node is version- and
   command-dependent. If it is Node, `Bun.redis` is `undefined` inside the ingest route and the
   failure looks like an application bug rather than a runtime mismatch.
2. **`ioredis`** — one dependency and its transitive tree. Runs under both Node and Bun, so the
   question above stops mattering. The de-facto standard client for roughly a decade, with the
   commands, pipelining, and reconnection behaviour this design needs already settled.
3. **One client per app** — `Bun.redis` in `apps/worker`, `ioredis` in `apps/web`. Recovers the
   zero-dependency win where it is safe.

## Decision

**`ioredis`, used by both applications through the single shared client the stack already
mandates.**

Alternative 1 is the better answer on dependency count and would have been taken if the runtime
question resolved cleanly. It does not resolve cleanly, and the failure mode is bad in a
specific way: it would surface as a broken ingest route during build step 1, which is the step
whose entire purpose is to establish that the pipe works. A dependency is cheaper than
ambiguity on the one path every customer's traffic crosses.

Alternative 3 was rejected on `tech-stack.yaml`'s own prohibition — "never add a second tool for
a job a listed tool already owns". Two clients means two connection-pool behaviours, two
reconnection semantics, and two sets of edge cases, in exchange for removing one dependency from
one of two apps.

## Tradeoffs

**We are carrying a dependency the runtime might have covered for free.** If Next.js's server is
confirmed to run under Bun, `Bun.redis` becomes strictly better than this choice and this ADR
should be superseded rather than quietly worked around.

We also inherit `ioredis`'s defaults, which are tuned for long-lived server processes. The
retry and reconnection behaviour needs to be set explicitly rather than accepted, because the
ingest route must never block a browser request waiting for a reconnect — a Redis outage is
supposed to lose the event and return 204, not hang.

## Consequences

- `tech-stack.yaml` gains `client: ioredis` under `cache_kv_pubsub` (version 3 → 4).
- One client, constructed once, in `lib/redis.ts`. Route handlers and the worker import it and
  never construct their own — already the stack's rule, now enforceable because there is a
  concrete thing to import.
- **Connection options are set explicitly, not inherited.** A short connect timeout and a
  bounded retry, so that Redis being unavailable fails fast on the ingest path rather than
  holding the request open. See [ADR-004](004-buffered-ingest-via-redis.md): ingest returns 204
  regardless, and Redis being down is the accepted data-loss window.
- Revisiting this is cheap and localised — the client is behind one module — which is why it is
  worth deciding now rather than blocking on the runtime investigation.

## Testing seams

None of its own. The client is exercised through [ADR-004](004-buffered-ingest-via-redis.md)'s
seam: the drain-and-insert cycle against a real Redis. A test that mocks the client would be
testing the mock.
