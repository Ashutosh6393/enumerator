# ADR-005: One application for now, with a thin ingest route that imports nothing

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.10, §7.2, §7.3

## Context

Ingest and the dashboard have opposite characteristics:

| | Ingest | Dashboard |
|---|---|---|
| Request volume | Very high — every pageview and ping from every visitor of every site | Very low — owners, occasionally |
| Work per request | Almost none: validate, push to Redis, reply | Complex: auth, several queries, chart data |
| What it needs | To be fast and never fall over | Rich features |

If both run in one deployment they share a pool of compute. A traffic spike on ingest, a bot
flood, or one customer's site going viral consumes that pool, and logging in starts failing.
The cheap high-volume path takes down the valuable low-volume path. Isolating these from each
other is one of the main reasons real systems are split into services at all.

Against that: three processes to run, deploy, and debug instead of one, while still learning
the domain and with no users yet.

## Alternatives

1. **One application** — one thing to build, deploy, and debug; the fastest route to a
   working product. Shared failure: a traffic spike degrades the dashboard.
2. **A separate ingest service from day one** — a spike cannot affect the dashboard, ingest
   scales on its own, and it matches how real systems are built. Costs more moving parts at
   exactly the point where moving parts are most expensive.

## Decision

**Alternative 1 — one application — with a rule attached.**

**The rule: the ingest route must stay thin and must not import anything from the rest of
the app.** No ORM, no auth code, no shared services. It validates, checks for bots, builds
the visitor hash, pushes to Redis, and returns. Its only dependencies are the Redis client, a
hashing function, and an in-memory cache of valid site IDs. **It never touches Postgres on
the request path** — a database call there would put Postgres on the hot path of every
pageview on every customer site, which is exactly what
[ADR-004](004-buffered-ingest-via-redis.md) exists to avoid.

The rule is the whole point. It keeps the split cheap. If ingest quietly grows imports into
the dashboard's code, extracting it later becomes a rewrite. Kept clean, it stays a move:
copy the file into its own service, point the script at a new URL, deploy.

Version one runs four things: the web app (dashboard, login, site management, ingest route,
serving the script), the ingest worker, the aggregator (session builder then rollups), and
the daily maintenance job. The last three are one process with three schedules, which keeps
deployment simple.

## Tradeoffs

**We gave up the isolation itself, for now.** A traffic spike on one customer's site can
slow the dashboard for everyone. This is the decision most likely to be revisited first, and
it is step one of the growth path in [ADR-003](003-postgres-now-clickhouse-later.md).

The thin-route rule is a discipline, not a mechanism. Nothing in the build enforces it today,
so it degrades silently if nobody is watching the imports.

## Consequences

- Extracting ingest later is a copy and a URL change, provided the rule holds.
- The rule needs enforcement that does not rely on memory — a lint boundary rule or an
  import check in CI. Worth adding when the route lands, not after it has grown imports.
- The thin route cannot do an ownership or existence check against the database, so site-ID
  validation runs off an in-memory cache refreshed on an interval. A newly registered site is
  therefore not immediately collectable — bounded by the refresh interval.
- The layered dependency rule in `.claude/rules/code-style.md`
  (routes → controllers → services → repository) does **not** apply to this route. It is
  deliberately a layer of one, and that exception should be documented where the route lives
  so nobody "fixes" it into compliance.

## Amendment to the approved stack

`tech-stack.yaml` previously specified `apps/server` on Elysia.js alongside `apps/web` on
Next.js. That is a different topology from the one decided here, so **this ADR is the record
for amending it** (version 2 → 3), as the file's own escalation rules require.

The considered alternative was keeping Elysia and putting ingest there, which would have
delivered much of the isolation this ADR defers — arguably making alternative 2 nearly free.
It was rejected because a second web framework means two deployments and two sets of
middleware, auth wiring, and error handling to maintain before the product has a single user.
The isolation is worth having *later*, when there is traffic to isolate; paying for it now
buys nothing measurable.

What changed in `tech-stack.yaml`:

- `apps/server` (Elysia) removed. HTTP is served by Next.js route handlers.
- `apps/web` now carries the dashboard, auth, site management, the ingest route, and the
  tracking script.
- `apps/worker` added for the three background processes, with no HTTP surface.
- The layered dependency rule survives, rooted in the Next.js app's server directory, with
  the ingest route recorded as an explicit documented exception.

Reintroducing a separate web framework now requires superseding this ADR.

## Testing seams

The import boundary is mechanically checkable — assert the ingest module's dependency graph
contains only the Redis client and the hashing function. That is a better test than any
behavioural one, because the failure mode is architectural drift rather than a wrong answer.
