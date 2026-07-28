# Buffered Ingest — Implementation

Live state. The **source of truth** for where things stand. An agent resuming this feature
reads this file first and picks up from it.

Update it after every task. Never batch updates.

- **Status:** not-started
- **Branch:** `feat/buffered-ingest`
- **Spec:** `design.md` · **ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Current task:** task 1 done — task 2 is ready to start

> `design.md` is `approved` and all five open questions are resolved. The loop may begin.

---

## Task states

| State | Meaning |
|---|---|
| `pending` | Not started. Dependencies may not be met yet. |
| `red` | Failing test written and confirmed failing for the right reason. |
| `green` | Code passes the test. Not yet committed. |
| `done` | **Test agent confirmed all test cases pass**, committed. |
| `blocked` | Attempt budget exhausted. Work stops here. |

A task reaches `done` only on the test agent's confirmation. The coder agent never marks its
own task complete.

---

## Tasks

In dependency order. Each task must be independently testable and map to test IDs in
`design.md`.

| # | Task | Depends on | Tests | Slice | State | Attempts | Commit |
|---|---|---|---|---|---|---|---|
| 1 | `packages/shared`: `IngestEventSchema` and `BufferedEventSchema`, strict, types via `z.infer` | — | T-07, T-09 | 1 | `done` | 1/3 | `5644434` |
| 2 | `apps/web/src/server/lib/env.ts`: Zod env parsed at boot — Redis URL, daily salt, site ID, expected origin | — | — | 1 | `pending` | 0/3 | — |
| 3 | `apps/web/src/server/lib/redis.ts`: the one shared `ioredis` client, explicit connect timeout and bounded retry, namespaced keys | 2 | — | 1 | `pending` | 0/3 | — |
| 4 | `apps/web/src/server/lib/visitor-hash.ts`: pure `(salt, ip, ua, siteId) → hash` | 2 | T-01, T-02, T-03 | 1 | `pending` | 1/3 | (pending commit hash) |
| 5 | `apps/web/src/app/api/e/route.ts`: size cap → parse → hash → RPUSH → 204. Read the Next 16 docs first | 1, 3, 4 | T-04, T-05, T-06, T-07, T-08, T-09 | 1 | `pending` | 0/3 | — |
| 6 | `apps/web/public/s.js`: pageview only, POST to `/api/e`, `crypto.randomUUID()`, never throws into the console | 5 | — | 1 | `pending` | 0/3 | — |
| 7 | `apps/web/src/server/lib/origin.ts`: normalise and compare a domain | — | T-11, T-13 | 2 | `pending` | 0/3 | — |
| 8 | `apps/web/src/server/lib/site-cache.ts`: env-backed lookup behind a `resolveSite(siteId)` seam | 2 | T-10 | 2 | `pending` | 0/3 | — |
| 9 | `apps/web/src/server/lib/rate-limit.ts`: Redis counters, per site ID and per IP | 3 | T-14, T-15 | 2 | `pending` | 0/3 | — |
| 10 | Wire checks 3–5 into the route in ADR-008's order | 5, 7, 8, 9 | T-10, T-12, T-14, T-15, T-16 | 2 | `pending` | 0/3 | — |
| 11 | `scripts/check-ingest-imports.ts` + turbo task: fail if the route's import graph widens | 10 | T-17 | 2 | `pending` | 0/3 | — |
| 12 | `packages/db`: Prisma setup, `RawEvent` model with `@@id([eventId, receivedAt])`, first migration | — | T-23 | 3 | `pending` | 0/3 | — |
| 13 | `apps/worker`: package scaffold, env schema, entry point, `dev` script as `bun run --watch`, workspace registration | 12 | — | 3 | `pending` | 0/3 | — |
| 14 | `apps/worker/src/raw-events.repository.ts`: raw-SQL bulk insert, conflict-ignore on the composite key | 12, 13 | T-18, T-19, T-23 | 3 | `pending` | 0/3 | — |
| 15 | `apps/worker/src/drain.ts`: LMOVE ≤100 to processing, insert, LREM. Re-validate the payload on process | 14 | T-18, T-19, T-21 | 3 | `pending` | 0/3 | — |
| 16 | Recover orphaned processing entries on worker start | 15 | T-20 | 4 | `pending` | 0/3 | — |
| 17 | Retry with growing delay when Postgres is unreachable; leave entries recoverable | 15 | T-22 | 4 | `pending` | 0/3 | — |
| 18 | `apps/worker/src/health.ts`: expose and log queue depth | 15 | T-24 | 4 | `pending` | 0/3 | — |

**Task 5 is the one to watch.** It carries six test IDs and touches the Next.js API most likely
to differ from training data. If it needs a third attempt, split it — parse-and-respond first,
hash-and-enqueue second — rather than spending the budget.

**Task 13 carries a deferred decision.** The `dev` script is settled (`bun run --watch` under
`turbo run dev`). **Where the worker runs in production is not, and must be raised when this
task is reached** rather than assumed. `hosting / deploy target` is `undecided` in
`tech-stack.yaml`, and the answer changes task 17: a persistent polling loop wants growing
backoff, whereas a cron-invoked drain wants the invocation to exit and the schedule to be the
retry. Build task 13 for the persistent-loop shape, flag it, and do not let the deferral pass
silently into task 17.

### Attempt budget

**3 code attempts per task.** Resets each task, never carries over.

Stop early — do not spend the remaining budget — if the **same failure signature appears twice
in a row**. An identical error twice means the problem is not understood, and further attempts
distort the implementation to satisfy an assertion nobody has understood.

Environmental failures (missing dependency, bad import, config, flake) do not consume an
attempt. Fix them and retry.

On exhaustion: mark `blocked`, fill in the record below, **stop**. Do not start the next task
— tasks are dependency-ordered.

---

## PR slices

Each slice ships independently: summary → human review → PR → CI review.
Max 5–7 files (excluding tests) and 500 lines per slice.

| Slice | Contains | Files | State | PR |
|---|---|---|---|---|
| 1 | Tasks 1–6 — script, route, hash, Redis push | 7 | `pending` | — |
| 2 | Tasks 7–11 — origin, site cache, rate limit, import check | 5 | `pending` | — |
| 3 | Tasks 12–15 — Prisma, worker, bulk insert, drain | 6 | `pending` | — |
| 4 | Tasks 16–18 — crash recovery, retry, queue depth | 2 | `pending` | — |

**Slice 1 ships a public unauthenticated endpoint with no rate limit.** It must not be
deployed anywhere reachable until slice 2 lands. See the risk table in `design.md` — the
alternative is reordering slices 1 and 2, which is the human's call at the gate.

---

## Blocked

Nothing is blocked.

---

## Test revisions

Every deliberate change to a test, with justification. Written by the **test agent only**.
A revision on a task that was failing gets extra scrutiny from the human reviewer.

| Date | Test | Change | Why |
|---|---|---|---|
| | | | |

---

## Session notes

Newest first. Keep entries short — this is a handoff, not a diary.

### 2026-07-27

- **Done:** spec scaffolded and approved. ADRs 001–013 accepted; ADR-014 added for the Redis
  client. `tech-stack.yaml` at version 4. Config breakage fixed in `4241eb3` — the old task 1
  is gone and every task renumbered down by one.
- **State:** `design.md` is `approved`, all five open questions resolved. Nothing started.
- **Next:** task 1 — `packages/shared` schemas. Test agent writes the failing test first.
- **Watch out for:**
  - **`turbo run` is broken on this machine.** A Windows Application Control policy blocks
    `turbo.exe` (`spawn UNKNOWN`). `bun x tsc --noEmit` inside a workspace works. No slice can
    be verified through turbo until this is resolved or a fallback is agreed.
  - `apps/web` is Next.js 16 and `apps/web/AGENTS.md` warns it differs from training data.
    Read `node_modules/next/dist/docs/` before task 5, not after it fails.
  - `received_at` is stamped by the route, never the worker. See `design.md` — it is the
    difference between at-least-once delivery and at-least-once counting.
