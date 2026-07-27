# Buffered Ingest — Implementation

Live state. The **source of truth** for where things stand. An agent resuming this feature
reads this file first and picks up from it.

Update it after every task. Never batch updates.

- **Status:** not-started
- **Branch:** `feat/buffered-ingest`
- **Spec:** `design.md` · **ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Current task:** none

> `design.md` Status is still `draft`. **Do not start task 1 until it is `approved` and the
> five open questions are answered** — task 2 cannot be written without knowing which Redis
> client to use.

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
| 1 | Fix `apps/web/tsconfig.json` to extend `@enumerator/typescript-config`; confirm `bun run typecheck` runs | — | — | 1 | `pending` | 0/3 | — |
| 2 | `packages/shared`: `IngestEventSchema` and `BufferedEventSchema`, strict, types via `z.infer` | 1 | T-07, T-09 | 1 | `pending` | 0/3 | — |
| 3 | `apps/web/src/server/lib/env.ts`: Zod env parsed at boot — Redis URL, daily salt, site ID, expected origin | 1 | — | 1 | `pending` | 0/3 | — |
| 4 | `apps/web/src/server/lib/redis.ts`: the one shared client, namespaced keys | 3 | — | 1 | `pending` | 0/3 | — |
| 5 | `apps/web/src/server/lib/visitor-hash.ts`: pure `(salt, ip, ua, siteId) → hash` | 3 | T-01, T-02, T-03 | 1 | `pending` | 0/3 | — |
| 6 | `apps/web/src/app/api/e/route.ts`: size cap → parse → hash → RPUSH → 204. Read the Next 16 docs first | 2, 4, 5 | T-04, T-05, T-06, T-07, T-08, T-09 | 1 | `pending` | 0/3 | — |
| 7 | `apps/web/public/s.js`: pageview only, `crypto.randomUUID()`, never throws into the console | 6 | — | 1 | `pending` | 0/3 | — |
| 8 | `apps/web/src/server/lib/origin.ts`: normalise and compare a domain | 1 | T-11, T-13 | 2 | `pending` | 0/3 | — |
| 9 | `apps/web/src/server/lib/site-cache.ts`: env-backed lookup behind a `resolveSite(siteId)` seam | 3 | T-10 | 2 | `pending` | 0/3 | — |
| 10 | `apps/web/src/server/lib/rate-limit.ts`: Redis counters, per site ID and per IP | 4 | T-14, T-15 | 2 | `pending` | 0/3 | — |
| 11 | Wire checks 3–5 into the route in ADR-008's order | 6, 8, 9, 10 | T-10, T-12, T-14, T-15, T-16 | 2 | `pending` | 0/3 | — |
| 12 | `scripts/check-ingest-imports.ts` + turbo task: fail if the route's import graph widens | 11 | T-17 | 2 | `pending` | 0/3 | — |
| 13 | `packages/db`: Prisma setup, `RawEvent` model with `@@id([eventId, receivedAt])`, first migration | 1 | T-23 | 3 | `pending` | 0/3 | — |
| 14 | `apps/worker`: package scaffold, env schema, entry point, workspace registration | 13 | — | 3 | `pending` | 0/3 | — |
| 15 | `apps/worker/src/raw-events.repository.ts`: raw-SQL bulk insert, conflict-ignore on the composite key | 13, 14 | T-18, T-19, T-23 | 3 | `pending` | 0/3 | — |
| 16 | `apps/worker/src/drain.ts`: LMOVE ≤100 to processing, insert, LREM. Re-validate the payload on process | 15 | T-18, T-19, T-21 | 3 | `pending` | 0/3 | — |
| 17 | Recover orphaned processing entries on worker start | 16 | T-20 | 4 | `pending` | 0/3 | — |
| 18 | Retry with growing delay when Postgres is unreachable; leave entries recoverable | 16 | T-22 | 4 | `pending` | 0/3 | — |
| 19 | `apps/worker/src/health.ts`: expose and log queue depth | 16 | T-24 | 4 | `pending` | 0/3 | — |

**Task 6 is the one to watch.** It carries six test IDs and touches the Next.js API most
likely to differ from training data. If it needs a third attempt, split it — parse-and-respond
first, hash-and-enqueue second — rather than spending the budget.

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
| 1 | Tasks 1–7 — script, route, hash, Redis push | 8 | `pending` | — |
| 2 | Tasks 8–12 — origin, site cache, rate limit, import check | 5 | `pending` | — |
| 3 | Tasks 13–16 — Prisma, worker, bulk insert, drain | 6 | `pending` | — |
| 4 | Tasks 17–19 — crash recovery, retry, queue depth | 2 | `pending` | — |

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

- **Done:** spec scaffolded. ADRs 001–013 accepted. Branch `feat/buffered-ingest` created.
- **State:** `design.md` is `draft`, awaiting human approval of the slice plan and the five
  open questions.
- **Next:** answer the open questions, set `design.md` Status to `approved`, then task 1.
- **Watch out for:** `apps/web/tsconfig.json` extends `@codewalk/typescript-config`, which
  does not exist — typecheck is broken before any of this starts. That is task 1.
