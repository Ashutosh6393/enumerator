# Buffered Ingest — Design

The plan. Source of truth for **what** gets built. Nothing gets implemented that is not
described here.

> **This is not an ADR.** The decision and its rationale live in
> `docs/adr/004-buffered-ingest-via-redis.md`. This document assumes that decision is made
> and describes how it lands in the codebase.

- **Source ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Also implements:** [ADR-005](../../docs/adr/005-single-app-thin-ingest-route.md) (thin route),
  [ADR-002](../../docs/adr/002-cookieless-daily-visitor-hash.md) (visitor hash),
  [ADR-008](../../docs/adr/008-public-site-id-origin-check.md) (attribution, origin, rate limits),
  [ADR-010](../../docs/adr/010-partitioned-raw-events-retention.md) (composite key only),
  [ADR-014](../../docs/adr/014-ioredis-as-the-redis-client.md) (Redis client)
- **Build order:** step 1 of `docs/adr/README.md` — *"prove the pipe"*
- **Status:** approved
- **Approved by:** Ashutosh on 2026-07-27

---

## What we're building

A page carrying our script tag produces a row in `raw_events`. The script sends one event
per page opening to a public unauthenticated endpoint; the endpoint validates it, turns the
IP into a visitor hash and throws the IP away, pushes the event onto a Redis list, and
returns 204. A separate worker process drains that list in batches of 100 and bulk-inserts
them into Postgres, surviving its own death mid-batch without losing or duplicating a row.

After this ships: no login, no dashboard, no sessions, no rollups. One row, end to end,
demonstrably.

## Why now

It is step 1 of the build order because it is the part that could invalidate the rest. Every
later step reads what this step writes.

---

## Scope

### In scope

- Tracking script: **one pageview event per page load**, served from `/s.js`
- Ingest route: size cap → shape validation → site lookup → origin check → rate limit →
  visitor hash → Redis push → 204
- Visitor hash as a pure function of `(daily_salt, ip, user_agent, site_id)`; IP discarded
- Redis buffer: a queue list plus a companion processing list (at-least-once)
- Worker: drain ≤100, bulk insert ignoring conflicts, clear processing entries
- `raw_events` table with the **composite primary key** `(event_id, received_at)`
- Recovery of orphaned processing entries on worker start
- Queue depth exposed as a health number
- A CI check that the ingest route's import graph stays thin (ADR-005)

### Out of scope

- **Heartbeat pings, visibility handling, `sendBeacon`, SPA navigation** — ADR-007, build
  step 2. The script here is pageview-only and will be replaced, not extended around.
- **Sessions, rollups, dashboard** — build steps 3, 4, 6.
- **Bot detection** — ADR-009, build step 9. No `is_bot` column yet; it arrives as a
  migration then.
- **Table partitioning** — ADR-010, build step 8. The table is created unpartitioned. Only
  the *key* is decided now, per the warning in `docs/adr/README.md`.
- **Accounts, the `sites` table, site registration** — ADR-011, build step 5. Site IDs and
  their expected origins come from env at this step.
- **Salt rotation and the maintenance job** — ADR-010, build step 8. Today's salt comes from
  env at this step.
- **The five-minute `online` set** for realtime visitors — ADR-013, build step 7. The worker
  does not populate it yet.
- **Real alerting** on queue depth — `observability` is `undecided` in `tech-stack.yaml`.
  We expose and log the number; wiring it to a destination waits for that decision.
- **Serving the script from the customer's own domain** — ADR-008, explicitly out of scope.

Anything discovered mid-build that is not in the in-scope list goes to **Deferred work** in
`summary.md`. It does not get built.

---

## Approach

```
browser (/s.js)  ──POST /api/e──▶  route handler  ──RPUSH──▶  Redis queue list
                                    (thin, no DB)                    │
                                                                LMOVE ≤100
                                                                     ▼
                                                            Redis processing list
                                                                     │
                                                          bulk INSERT … ON CONFLICT
                                                                     ▼
                                                              Postgres raw_events
                                                                     │
                                                                LREM processed
```

### Three constraints that are not obvious and are easy to get wrong

**1. `received_at` is stamped by the route, never by the worker.**
The primary key is `(event_id, received_at)` because ADR-010 will partition on the
timestamp. That means conflict-ignoring insert only deduplicates if a replayed event carries
the *same* `received_at` it had the first time. If the worker stamps it at insert time, a
retry after a mid-batch crash writes a second row with a different key and the at-least-once
guarantee of ADR-004 silently becomes at-least-once *counting*. The timestamp travels in the
Redis payload. **T-19 and T-20 exist to catch this.**

**2. The daily salt reaches the route through Redis, not Postgres.**
ADR-002 keeps the salt in its own table; ADR-005 forbids the ingest route from touching
Postgres on the request path. Those only reconcile if the salt is published to Redis by a
server-side process and read from there by the route. At this step there is no such process,
so the salt comes from validated env. The route reads it through one accessor so step 8
swaps the source without touching the hash or the route.

**3. Every outcome returns 204 with an empty body.**
Rejected, rate-limited, malformed, unknown site — all 204, no body (ADR-004). The browser
has nothing to do with an error, and telling an abuser which forgeries worked is free
intelligence. This makes the tests assert on *effects* (was it enqueued?) rather than on
status codes.

### Validation order

Cheapest first, so abuse costs us least (ADR-008):

| # | Check | Rejects |
|---|---|---|
| 1 | `Content-Length` / body size cap | oversized bodies before parsing |
| 2 | Zod shape validation, strict, unknown keys dropped | malformed payloads, free-storage abuse |
| 3 | Site ID present in the in-memory cache | unknown sites |
| 4 | Normalised `Origin` equals the site's registered domain | casual forgery |
| 5 | Redis rate limit, per site ID **and** per IP | volume abuse |
| 6 | Visitor hash | — |
| 7 | `RPUSH` to the queue list | — |

### Data model

New package `packages/db` (per `tech-stack.yaml` → `server.database.rules`).

```prisma
model RawEvent {
  eventId     String   @map("event_id")        // browser-generated, ADR-004
  receivedAt  DateTime @map("received_at")     // stamped by the route, ADR-010
  siteId      String   @map("site_id")
  visitorHash String   @map("visitor_hash")
  path        String
  referrer    String?
  userAgent   String?  @map("user_agent")
  country     String?
  sessionId   String?  @map("session_id")      // nullable, filled by ADR-007 later

  @@id([eventId, receivedAt])
  @@index([siteId, receivedAt])
  @@map("raw_events")
}
```

Notes:

- **No IP column, ever.** ADR-002. The IP is an input to the hash and to country lookup, then
  discarded.
- **No full URL with query string.** `path` only — a query string can carry personal data and
  would change the legal position (`CONTEXT.md`, constraints).
- `sessionId` is nullable now and stays nullable; the browser cannot know a server-derived ID.
- The table is an ordinary Prisma model at this step. The **bulk insert is raw SQL** inside
  the repository layer (`tech-stack.yaml` → `raw_sql_exception`), because Prisma's
  `createMany` does not express conflict-ignore against a composite key the way ADR-004 needs.
- Country resolution is stubbed to `null` — the IP-to-country database is a dependency nobody
  has chosen. Open question rather than a guess.

### API surface

| Method | Route | Purpose | Auth |
|---|---|---|---|
| `POST` | `/api/e` | Receive one event | public, unauthenticated |
| `GET` | `/s.js` | Serve the tracking script | public, static |

Both names are deliberately non-descriptive. ADR-008's "ad blocker trap": blockers match on
path and filename, so `analytics.js` posting to `/track` loses a measurable share of
visitors. `/s.js` is fixed by ADR-008; `/api/e` is proposed here — see open questions.

### Validation

Zod, in `packages/shared`, consumed by both `apps/web` and `apps/worker` — the payload is
validated **on enqueue and on process** (`tech-stack.yaml` → `task_queue.rules`, which
applies to the buffer payload even though the buffer is not BullMQ).

- `IngestEventSchema` — what the browser sends. Unknown keys are **dropped**, using Zod's default
  strip behaviour. An earlier revision of this line said `.strict()`; that contradicted T-09,
  which asserts that a body carrying an extra field still produces a queue entry and that the
  entry merely lacks the extra key. `.strict()` would reject the whole event and leave no entry
  at all. Strip is what is built.
- **No control characters in any string field.** Every string on the ingest payload is refused if
  it contains a C0 control character or `DEL` (` `–``, ``). `visitorHash` joins
  its four inputs with `\0` to stop `("ab","c")` and `("a","bc")` colliding, which only holds if
  a `\0` cannot appear *inside* an input. The guard belongs at the boundary rather than inside
  the hash: the hash is a pure function and should not be in the business of distrusting its
  arguments. See T-25.
- `BufferedEventSchema` — what goes on the Redis list: the validated event plus
  `receivedAt`, `visitorHash`, `country`. This is the contract between the two apps and the
  reason the schema is shared rather than duplicated.
- `EnvSchema` per app, parsed at boot, failing fast.

Types are derived with `z.infer` throughout. No hand-written parallel interfaces.

### UI

None. The only browser-facing artefact is `/s.js`, which renders nothing.

### Existing code to reuse

Almost nothing exists yet — `apps/web` is an unmodified Next.js 16 starter (`layout.tsx`,
`page.tsx`, `globals.css`). This spec establishes the patterns later specs follow, which is
why the file layout below follows `tech-stack.yaml` → `server.folder_structure` exactly
rather than inventing one.

Buy-vs-build checks made:

| Need | Decision |
|---|---|
| Event ID generation | `crypto.randomUUID()` — in every target browser. No library. |
| Hashing | `node:crypto` `createHash('sha256')`. No library. |
| Redis client | `ioredis` — [ADR-014](../../docs/adr/014-ioredis-as-the-redis-client.md). Explicit connect timeout and bounded retry. |
| Bulk insert | Prisma raw query API. No second driver (ADR-010 rejected one explicitly). |
| Queue | A plain Redis list, **not BullMQ** — `tech-stack.yaml` → `not_for_the_event_buffer`. |

---

## Files touched

Keep this current. It is how PR slices get sized.

| Path | Change | Layer | Slice |
|---|---|---|---|
| `packages/shared/package.json` | new | package | 1 |
| `packages/shared/src/event.ts` | new | schema | 1 |
| `apps/web/src/server/lib/env.ts` | new | lib | 1 |
| `apps/web/src/server/lib/redis.ts` | new | lib | 1 |
| `apps/web/src/server/lib/visitor-hash.ts` | new | lib | 1 |
| `apps/web/src/app/api/e/route.ts` | new | route | 1 |
| `apps/web/public/s.js` | new | script | 1 |
| `apps/web/src/server/lib/site-cache.ts` | new | lib | 2 |
| `apps/web/src/server/lib/origin.ts` | new | lib | 2 |
| `apps/web/src/server/lib/rate-limit.ts` | new | lib | 2 |
| `apps/web/src/server/lib/client-ip.ts` | new | lib | 2 |
| `apps/web/src/app/api/e/route.ts` | modify | route | 2 |
| `scripts/check-ingest-imports.ts` | new | ci | 2 |
| `packages/db/prisma/schema.prisma` | new | db | 3 |
| `packages/db/src/client.ts` | new | db | 3 |
| `apps/worker/package.json` | new | app | 3 |
| `apps/worker/src/index.ts` | new | app | 3 |
| `apps/worker/src/drain.ts` | new | service | 3 |
| `apps/worker/src/raw-events.repository.ts` | new | repository | 3 |
| `apps/worker/src/drain.ts` | modify | service | 4 |
| `apps/worker/src/health.ts` | new | lib | 4 |

Excluding tests, each slice must stay within **5–7 files / 500 lines**. Slice 1 is at 7 and is
the one to watch; `packages/shared/package.json` is a config one-liner, so the reviewable
surface is 6.

---

## Slice plan

Vertical, dependency-ordered, each independently shippable.

### Slice 1 — a pageview from a real page lands in Redis

- **Blast radius:** `packages/shared/`, `apps/web/src/server/lib/`, `apps/web/src/app/api/e/`,
  `apps/web/public/s.js`. **Nothing under `packages/db`, `apps/worker`, or
  `apps/web/src/app/(anything else)`.**
- **Acceptance:** put the script tag on a local page, load it, and `LLEN` on the Redis queue
  list goes from 0 to 1. The entry contains a visitor hash, a server-stamped `receivedAt`, and
  no IP anywhere in it.
- **Tests:** T-01, T-02, T-03, T-04, T-05, T-06, T-07, T-08, T-09, T-25

### Slice 2 — the route rejects forged and abusive traffic

- **Blast radius:** `apps/web/src/server/lib/{site-cache,origin,rate-limit,client-ip}.ts`,
  `apps/web/src/app/api/e/route.ts`, `scripts/check-ingest-imports.ts`, `turbo.json`.
  **No changes to the hash, the script, or the shared schema.**
  `client-ip.ts` was added to this slice by [ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md);
  it extracts the header read that already lives in the route, and adds no new behaviour.
- **Acceptance:** an event with a forged origin, an unknown site ID, or beyond the rate limit
  gets 204 and is not enqueued. The import check fails CI if the route imports Prisma.
- **Tests:** T-10, T-11, T-12, T-13, T-14, T-15, T-16, T-17

### Slice 3 — events reach Postgres

- **Blast radius:** `packages/db/`, `apps/worker/`, root `package.json` workspaces.
  **No changes under `apps/web`.**
- **Acceptance:** with the worker running, loading the page produces a row in `raw_events`
  with the composite key populated. Running the drain twice over the same batch leaves the
  row count unchanged.
- **Tests:** T-18, T-19, T-21, T-23

### Slice 4 — the pipe survives a crash

- **Blast radius:** `apps/worker/src/drain.ts`, `apps/worker/src/health.ts`.
  **No schema change, no route change.**
- **Acceptance:** kill the worker mid-batch, restart it, and every event lands exactly once.
  Queue depth is readable as a number.
- **Tests:** T-20, T-22, T-24

**Slices 1 and 3 are build-order step 1 proper** ("prove the pipe"). Slices 2 and 4 complete
ADR-004 and ADR-008 and are what make it safe to point a real site at.

---

## Test cases

Every task in `implementation.md` maps to one or more of these IDs. If a behaviour is not
listed here, there is no test for it, and it does not get built.

| ID | Verifies | Type | Given → When → Then |
|---|---|---|---|
| T-01 | Hash is deterministic | unit | same salt, IP, UA, site → hash twice → identical |
| T-02 | Yesterday's hashes are unmatchable | unit | same IP/UA/site, two different salts → hash each → different, with no derivable relation |
| T-03 | Hashes do not leak across sites | unit | same visitor, two site IDs → hash each → different |
| T-04 | The IP never survives | unit | event with IP → build buffered payload → payload has no IP field and no IP substring |
| T-05 | Valid event is enqueued | integration | valid body + matching origin → POST → 204, empty body, one entry on the Redis queue list |
| T-06 | Buffered payload carries `receivedAt` | integration | valid POST → inspect the queue entry → `receivedAt` present and server-stamped |
| T-07 | Malformed body is dropped | integration | body missing `path` → POST → 204, queue length unchanged |
| T-08 | Oversized body is rejected before parsing | integration | body over the cap → POST → 204, queue unchanged, no parse attempted |
| T-09 | Unknown fields do not persist | integration | body with an extra 4 KB field → POST → queue entry contains no extra field |
| T-10 | Unknown site ID is dropped | integration | site ID not in cache → POST → 204, queue unchanged |
| T-11 | Origin normalisation | unit | `https://www.x.com/`, `http://x.com`, `x.com:443` vs registered `x.com` → all match |
| T-12 | Origin mismatch is dropped | integration | origin `evil.com`, site registered to `x.com` → POST → 204, queue unchanged |
| T-13 | Subdomain is not a match | unit | origin `a.x.com` vs registered `x.com` → no match |
| T-14 | Rate limit caps a site | integration | N+1 events for one site ID → last → 204, queue length is N |
| T-15 | Rate limit caps an IP across site IDs | integration | N+1 events from one IP spread over two site IDs → limit still applies |
| T-16 | Limit check runs before hashing | unit | over-limit request → hash function is never called |
| T-17 | The ingest route stays thin | unit | resolve the route's transitive imports → **none** reach Prisma/`packages/db`, Better Auth, or `src/server/{controllers,services,repository}` |
| T-18 | A batch reaches Postgres | integration | 100 entries on the queue → run drain → 100 rows in `raw_events` |
| T-19 | Replay produces one set of rows | integration | drain the same batch twice → row count unchanged, no duplicates |
| T-20 | Mid-batch crash loses nothing | integration | entries left on the processing list, worker restarted → every event lands exactly once |
| T-21 | Drain is bounded | integration | 250 entries queued → one cycle → at most 100 consumed |
| T-22 | Postgres down loses nothing | integration | DB unreachable → run drain → entries remain recoverable, nothing dropped, retry delay grows |
| T-23 | Composite key is the real key | integration | insert two rows, same `event_id`, different `received_at` → both persist (proving the key, and why T-19 depends on the route stamping the time) |
| T-24 | Queue depth is observable | unit | N entries queued → read health → depth is N |
| T-25 | Control characters never reach the hash | unit | payload whose `siteId`, `path`, `referrer` or `userAgent` contains `\0` or another C0 control character → parse → rejected, so the `\0` delimiter in `visitorHash` cannot be forged across fields |

### Edge cases and failure modes

- **Empty / boundary:** empty body, body exactly at the size cap, `path` of `/`, missing
  `Origin` header entirely (treat as mismatch — drop).
- **Duplicate submission:** the whole point of T-19/T-20. At-least-once delivery makes
  duplicates normal, not exceptional.
- **Redis down:** ingest still returns 204 and the event is lost. This is the one accepted
  data-loss window (ADR-004). The route must not throw into the response path.
- **Postgres down:** ingest is unaffected; the queue grows; the worker retries.
- **Authorization:** not applicable — the endpoint is unauthenticated by design (ADR-005),
  and the site ID grants no authority (ADR-008, ADR-011).

---

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Worker stamps `received_at` instead of the route | Silent double counting on every retry — the exact bug the buffer exists to avoid | T-19, T-20, and the constraint stated in bold above |
| A public endpoint ships in slice 1 with no rate limit | Anyone can flood the buffer for the life of slice 1 | Slices 1 and 2 land together before any deploy, or slice 2 moves first. **Human call at the gate.** |
| Ingest route grows an import into the app | ADR-005's cheap extraction becomes a rewrite; nothing in the build catches it | T-17 as a CI check, added in slice 2 as ADR-005 requires — "when the route lands, not after" |
| Composite key deferred past this spec | A key migration on the largest table in the system | Key lands in slice 3. Called out in `docs/adr/README.md` for exactly this reason |
| Next.js 16 differs from training data | Route handler written against a stale API | `apps/web/AGENTS.md` requires reading `node_modules/next/dist/docs/` first. Non-negotiable for the route task |
| Integration tests need a real Redis and a real Postgres | Tests get mocked into meaninglessness | ADR-004's named seam is explicitly *against real services*. Mocking Redis here tests nothing |
| ~~The client IP is read from a spoofable header~~ | The per-IP rate limit (task 9, T-15) could be bypassed by rotating `x-forwarded-for`, and unique-visitor counts inflated at will | **Resolved 2026-07-28 by [ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md).** Vercel overwrites `x-forwarded-for` at its edge, so it is a platform guarantee rather than a client claim. Confined to one accessor, `client-ip.ts` |

---

## Reopened question — raised during slice 1, **resolved at the slice 1 gate**

> This section was added *after* this document was approved. It records a gap found while
> building task 5, not a change of direction. It was answered on 2026-07-28.

- [x] **Where does a trusted client IP come from?** This document specified that the IP is
  hashed and discarded, but never said where the route reads it from. Task 5 read the first hop
  of `x-forwarded-for`, because nothing better existed yet, and that header is appended to rather
  than overwritten — so with no proxy in front, the first entry is whatever the caller typed.
  The per-IP rate limit planned for task 9 would have been keyed on a value the attacker
  controls, and T-15 would have passed while the property it names was false.

  **Answer: deploy on Vercel, keep reading `x-forwarded-for`, and confine it to one accessor.**
  Recorded as [ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md);
  `tech-stack.yaml` is at version 5 with a `deployment` section.

  Vercel's [request headers documentation](https://vercel.com/docs/headers/request-headers)
  states that it overwrites `x-forwarded-for` and does not forward external IPs, expressly to
  prevent spoofing. The header is therefore a platform guarantee, not a client claim. **The
  runtime behaviour of slice 1 does not change** — what changes is that the trust assumption is
  now written down and has one place to live.

  Two things the ADR pins that are easy to get backwards:

  - **`x-vercel-forwarded-for` is the wrong header**, despite the name. Vercel documents it as
    the one it does *not* overwrite when a proxy sits on top, so it preserves upstream values.
  - **Vercel Enterprise's "trusted proxy" add-on re-enables a caller-supplied
    `X-Forwarded-For`.** Enabling it silently undoes this decision.

  Task 9 is unblocked and T-15 now tests a real property.

---

## Resolved questions

All five answered by Ashutosh on 2026-07-27, at the spec gate.

- [x] **Which Redis client?** `ioredis`. `Bun.redis` would have cost no dependency but only
  exists when the process runs under Bun, and whether the Next.js server does is unconfirmed —
  an ambiguous client on the ingest hot path is worse than one dependency. Recorded as
  [ADR-014](../../docs/adr/014-ioredis-as-the-redis-client.md); `tech-stack.yaml` is at
  version 4.
- [x] **Ingest endpoint path.** `/api/e`. No dictionary word for a blocker's filter rule to
  match, and the same register as `/s.js`. What it means is documented where the route lives,
  since the name cannot carry it.
- [x] **IP-to-country database.** Stubbed. `country` is written as `null` and no database is
  chosen. The column exists from slice 3; nothing reads it before build step 6, by which point
  hosting is decided and a host-provided header (`x-vercel-ip-country`, `CF-IPCountry`) may
  remove the need for a database entirely.
- [x] **Where does the worker run?** Development: `bun run --watch`, wired as `apps/worker`'s
  `dev` script so `turbo run dev` starts it alongside Next. **Production answered 2026-07-30:
  a persistent Fly Machine** — [ADR-016](../../docs/adr/016-fly-machines-for-the-worker.md),
  `tech-stack.yaml` is at version 6. Deferred through slice 3 on the basis that `drain()` is
  identical either way, and settled before slice 4 as planned. It was not free: the alternative
  was Vercel Cron, which would have made the schedule itself the retry and left task 17's
  growing delay with nowhere to keep a failure count. **Task 17's shape is therefore fixed —
  growing in-process backoff, count held in the loop.** No `fly.toml` or `Dockerfile` is written
  by this spec; deploy config lands with the slice that deploys.
- [x] **Pre-existing config breakage.** Fixed ahead of this spec in its own commit — the
  tsconfig `extends` name, the missing workspace dependency, and the `check-types` / `typecheck`
  task-name mismatch that hid both. `apps/web` now typechecks under `strict`.

## Environment

**`turbo run` works.** An earlier revision of this document recorded it as blocked by a Windows
Application Control policy (`spawn UNKNOWN`). That is no longer true: `bun x turbo run typecheck`
completes normally (2 packages, ~5s), verified 2026-07-28 during slice 1. The "before you finish"
checks in `CLAUDE.md` run as written, and no per-workspace fallback is needed.

**Redis is hosted, not local.** Development and test point at an Upstash instance over
`rediss://` (TLS), configured through `REDIS_URL`. `ioredis` handles the scheme without extra
options. Verified during slice 1: `PING`, `RPUSH`/`LLEN` and `LMOVE` all behave normally, so the
processing-list semantics ADR-004 depends on are available.

Two consequences worth holding on to:

- **Integration tests cross the internet.** They are slower than a loopback Redis and can be
  flaky under a tight `commandTimeout`. The 1s ceiling in `lib/redis.ts` is deliberate — ADR-004
  wants the ingest path to fail fast — so if tests flake, raise the timeout in the *test* setup
  rather than loosening the production client.
- **Connection count is capped** on hosted tiers. `lib/redis.ts` caches the client on `globalThis`
  outside production for exactly this reason: without it, `next dev` opens a new connection on
  every edit until the cap is hit.
