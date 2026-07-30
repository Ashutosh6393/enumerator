# Buffered Ingest — Implementation

Live state. The **source of truth** for where things stand. An agent resuming this feature
reads this file first and picks up from it.

Update it after every task. Never batch updates.

- **Status:** complete — all 18 tasks `done`, all five slices merged
- **Branch:** `feat/worker-resilience` for slice 4 (earlier slices each had their own `feat/*`
  branch; the single `feat/buffered-ingest` branch named in this spec's `CLAUDE.md` was never
  how this feature was actually shipped)
- **Spec:** `design.md` · **ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Current task:** **none. This spec is finished and fully merged** — slices 1, 2, 2b, 3, 3b and
  4 ([#3](https://github.com/Ashutosh6393/enumerator/pull/3), [#7](https://github.com/Ashutosh6393/enumerator/pull/7), [#8](https://github.com/Ashutosh6393/enumerator/pull/8), [#9](https://github.com/Ashutosh6393/enumerator/pull/9), [#10](https://github.com/Ashutosh6393/enumerator/pull/10), [#11](https://github.com/Ashutosh6393/enumerator/pull/11)),
  all 18 tasks `done`. **Do not start a new slice here — there are none left.** The next work is
  build step 2 (ADR-007), which needs its own spec.
- **Before this serves real traffic, three things are still outstanding and none of them are in
  this spec:** there is **no CI**, so the ADR-005 import tripwire does not block a merge; there
  is **no deploy config** (`fly.toml`, `Dockerfile`); and the worker's **graceful shutdown has
  never been verified on a real host** — Windows cannot deliver the signal. See `summary.md`'s
  Deferred work.
- **Use `bun run test` from the root, not `bun x turbo run test`** — only the root script
  serialises the workspaces.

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
| 1b | `packages/shared`: reject C0 control characters and `DEL` in `siteId`, `path`, `referrer`, `userAgent` — the boundary guard the `\0` join in `visitor-hash.ts` depends on | 1, 4 | T-25 | 1 | `done` | 1/3 | `c272437`, `2a0f01b` |
| 2 | `apps/web/src/server/lib/env.ts`: Zod env parsed at boot — Redis URL, daily salt, site ID, expected origin | — | — | 1 | `done` | 1/3 | `cf82bc2` |
| 3 | `apps/web/src/server/lib/redis.ts`: the one shared `ioredis` client, explicit connect timeout and bounded retry, namespaced keys | 2 | — | 1 | `done` | 1/3 | `45ef94a` |
| 4 | `apps/web/src/server/lib/visitor-hash.ts`: pure `(salt, ip, ua, siteId) → hash` | 2 | T-01, T-02, T-03 | 1 | `done` | 1/3 | `39d706b`, `198a7ca` |
| 5 | `apps/web/src/app/api/e/route.ts`: size cap → parse → hash → RPUSH → 204. Read the Next 16 docs first | 1, 3, 4 | T-04, T-05, T-06, T-07, T-08, T-09 | 1 | `done` | 1/3 | `70fac8a`, `2f0ecce`, + this commit |
| 6 | `apps/web/public/s.js`: pageview only, POST to `/api/e`, `crypto.randomUUID()`, never throws into the console | 5 | — | 1 | `done` | 1/3 | `e4fed7a` |
| 7 | `apps/web/src/server/lib/origin.ts`: normalise and compare a domain | — | T-11, T-13 | 2 | `done` | 1/3 | `1ee4693` |
| 8 | `apps/web/src/server/lib/site-cache.ts`: env-backed lookup behind a `resolveSite(siteId)` seam | 2 | T-10 (unit half) | 2 | `done` | 1/3 | `afb1f22` |
| 8b | `apps/web/src/server/lib/client-ip.ts`: the one reader of the trusted IP header (ADR-015) | — | — | 2 | `done` | 1/3 | `5a4179d` |
| 9 | `apps/web/src/server/lib/rate-limit.ts`: Redis counters, per site ID and per IP | 3, 8b | T-14, T-15 (module half) | 2 | `done` | 1/3 | `38b2a86` |
| 10 | Wire checks 3–5 into the route in ADR-008's order — **one check per cycle, not all three at once** | 5, 7, 8, 9 | T-10, T-12, T-14, T-15, T-16 | 2 | `done` | 1/3 per cycle | next commit |
| 11 | `scripts/check-ingest-imports.ts` + turbo task: fail if the route's import graph widens | 10 | T-17 | 2b | `done` | 1/3 | `a145814` |
| 11b | Resolve `tsconfig` path aliases in the checker; cover the directory branch of the deny-list | 11 | T-17 | 2b | `done` | 1/3 | `a145814` |
| 12 | `packages/db`: Prisma setup, `RawEvent` model with `@@id([eventId, receivedAt])`, first migration | — | T-23 | 3 | `done` | 1/3 | this commit |
| 13 | `apps/worker`: package scaffold, env schema, entry point, `dev` script as `bun run --watch`, workspace registration | 12 | — | 3 | `done` | 1/3 | this commit |
| 14 | `apps/worker/src/raw-events.repository.ts`: raw-SQL bulk insert, conflict-ignore on the composite key | 12, 13 | T-18, T-19 (repository half), T-23 | 3 | `done` | 1/3 | `80a336f` |
| 15 | `apps/worker/src/drain.ts`: LMOVE ≤100 to processing, insert, LREM. Re-validate the payload on process | 14 | T-18, T-19, T-21 | 3 | `done` | 1/3 | this commit |
| 16 | Recover orphaned processing entries on worker start | 15 | T-20 | 4 | `done` | 1/3 | this commit |
| 17 | Retry with **growing in-process** delay when Postgres is unreachable; leave entries recoverable (ADR-016) | 15 | T-22 | 4 | `done` | 1/3 | this commit |
| 18 | `apps/worker/src/health.ts`: expose and log queue depth | 15 | T-24 | 4 | `done` | 1/3 | this commit |

**Task 16 widened slice 4's stated blast radius.** Slice 4 names only `drain.ts` and
`health.ts`, but task 15 built `drain()` without ever wiring it into `index.ts` — the worker
booted, registered signal handlers, and waited, but never drained. Task 16 also wires
`recoverProcessing()` and `drain()` into `index.ts`'s boot sequence (Redis + Prisma clients
built from `./env`, `recoverProcessing()` once at boot, then a drain loop with a 1s idle poll).
This was raised with and approved by the human before work started; not re-litigated here.

**Two defects in that loop were caught in review, not by a test, and `index.ts` has no test IDs
against it — so reading it is the only gate it gets.** The first version spun: it called `drain()`
with no pacing, so an idle worker issued `LLEN` as fast as the event loop turned, against a
**hosted Upstash instance billed per command**. The second raced `drain()` itself against the
shutdown promise, which abandoned an in-flight cycle mid-insert and made the graceful path
pointless — the reason to handle the signal at all is to finish the cycle in hand. The race
belongs on the *idle sleep*, not on `drain()`. Both are the kind of thing only a reader catches
here; do not "simplify" the race back onto `drain()`.

**Task 17 added a fourth file, `apps/worker/src/retry-delay.ts`.** `design.md` names only
`drain.ts` and `health.ts` for this slice, and the coder's first instinct was to put
`retryDelayMs` in `drain.ts`. It went in its own module instead because `code-style.md`
colocates `thing.ts` with `thing.test.ts` and the test agent had already written
`retry-delay.test.ts` — and because `drain.ts`'s exports are all draining concerns while a
backoff curve is not one. Slice 4 is therefore 4 non-test files, still inside the 5–7 limit.

**The retry ceiling is the load-bearing part of task 17, not the growth.** 1s doubling to a
60s cap. Unbounded growth is the failure that looks like success: a worker waiting hours
between attempts has silently stopped working *without exiting*, so nothing restarts it and
the queue grows until Redis fills. The plateau test is what pins this — it was proved by
deleting the `Math.min`, which produced a delay of `5.36e+303` ms.

**A process note worth keeping: the coder stopped rather than edit a test, and that was
right even though the fix was one line.** `retry-delay.test.ts` imported from `./drain`; the
coder reported it and halted instead of repointing the import itself. It did mark the task
`blocked`, which was wrong — `blocked` means the attempt budget is exhausted, not "waiting on
another agent" — and the coordinator corrected the row. The repoint needed no Test revisions
entry and no separate commit, because the file was still untracked: revising a test that never
landed is finishing a RED, not rewriting a committed assertion. **Check `git status` before
reaching for the revision process.**

**Task 18 counts the queue list only, deliberately — not queue plus processing.** T-24 says
"N entries queued → depth is N", and `health.test.ts` pins the narrow reading on purpose: it
puts 3 entries on the queue and 2 on the processing list and expects `3`. So a depth of 0 while
entries sit stranded mid-flight is **the design, not a bug**. If the number is ever meant to
answer "how far behind is the worker" rather than "how many events are waiting to start", that
is a different number and a different test. **Raised for the gate; the narrow reading was taken
as the default rather than guessed at.**

**Task 18's logging went through two rejected shapes, and the reason is worth keeping.** Logging
the depth every cycle buries task 17's failure lines under a repeated `0` at 1s intervals.
Logging it *only on change* fixes the noise and breaks the signal: a queue holding steady at a
non-zero depth never changes, so the log goes silent while the worker is badly behind — the same
failure as a depth hardcoded to `0`, reached a different way, and it looks healthy by omission.
**Unconditional every 30th cycle** is what shipped. The test agent flagged the change-only
version independently, which is the argument for having something other than the author read a
file that no test covers.

**Two things left undone on purpose, both for the gate:**

- **`drain()` and `queueDepth()` both `LLEN` the same key.** Collapsing them means `drain()`
  returning a count it has no other reason to return, coupling a drain to a health concern to
  save one cheap command. The depth read now sits inside the every-30th-cycle branch, so the
  cost is ~1 extra command per 30s, not per second.
- **The first depth line appears at ~30s, not at boot**, because the cycle counter increments
  before the modulo. A worker starting into a backlog is quiet for half a minute. One-line
  reorder if that matters; the boot already logs the recovered count.

**Task 5 is done.** It cost one attempt per cycle and never came near the budget. What it did
cost was the red step: see the slice 1 session note.

**Task 9 was unblocked on 2026-07-28.** The per-IP rate limit is keyed on the IP the route reads
from `x-forwarded-for`. That header is forgeable in general, but **not on Vercel**, which
overwrites it at the edge specifically to stop spoofing. Vercel is now the deploy target
([ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md), `tech-stack.yaml` v5), so
T-15 tests a real property. Task 8b confines the header read to one accessor before task 9 keys
a limiter on it — **do not read an IP header anywhere else**, and do not switch to
`x-vercel-forwarded-for`, which is the header Vercel does *not* overwrite.

**Task 10 wires three checks into one route.** Build them one per cycle — site cache, then
origin, then rate limit — each with its own failing test first. Wiring all three at once turns
T-10, T-12, T-14, T-15 and T-16 green simultaneously and you lose the red step on every one of
them, which is exactly what happened to four of task 5's six test IDs.

**Tasks 11 and 11b merged with slice 2b** ([#8](https://github.com/Ashutosh6393/enumerator/pull/8)).
Slice 2 came to 10 non-test files / 521 lines when built as one PR — over the 5–7 file /
500-line limit in `.claude/rules/git.md` — so task 11's checker shipped as its own stacked PR.

**Task 13's deferred decision was answered on 2026-07-30: a persistent Fly Machine**
([ADR-016](../../docs/adr/016-fly-machines-for-the-worker.md), `tech-stack.yaml` v6). It was
raised at the point task 13 was reached and deliberately left open through slice 3, on the basis
that task 15's `drain()` is identical either way — only the entry point and task 17's retry
differ. That held: nothing in slice 3 changed when the answer arrived.

**Task 17 is unblocked and its shape is now fixed — growing in-process backoff, failure count
held in the loop.** The rejected alternative was Vercel Cron, where the invocation exits and the
schedule *is* the retry; in that shape "growing delay" has nowhere to live without persisting a
count to Redis or Postgres, and the worker would acquire state it does not otherwise need.
**Do not persist a failure count.** Two Fly specifics that bear on the worker's code rather than
its config: the entrypoint must be PID 1 or `exec` into the process, or the signal reaches a
shell and task 13's graceful shutdown is silently dead; and `fly machine stop` sends SIGINT while
a machine stop sends SIGTERM, so `index.ts` handling both is load-bearing, not belt-and-braces.

**No `fly.toml` or `Dockerfile` is written by slice 4.** Slice 4's blast radius is `drain.ts` and
`health.ts`; deploy config lands with the slice that actually deploys. `kill_timeout` needs
raising above Fly's 5s default when it does, but that is an optimisation — `drain()` inserts
before it `LREM`s, so a cycle killed mid-flight stays recoverable by task 16.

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
| 1 | Tasks 1–6 — script, route, hash, Redis push | 7 | `merged` | [#3](https://github.com/Ashutosh6393/enumerator/pull/3) |
| 2 | Tasks 7–10b — origin, site cache, client IP, rate limit | 7 | `merged` | [#7](https://github.com/Ashutosh6393/enumerator/pull/7) |
| 2b | Tasks 11, 11b — import graph CI check, stacked on slice 2 | 3 | `merged` | [#8](https://github.com/Ashutosh6393/enumerator/pull/8) |
| 3 | Tasks 12–15 — Prisma, worker, bulk insert, drain | 6 | `merged` | [#9](https://github.com/Ashutosh6393/enumerator/pull/9) |
| 3b | ADR-016 — where the worker runs, docs only, stacked on slice 3 | 0 source | `merged` | [#10](https://github.com/Ashutosh6393/enumerator/pull/10) |
| 4 | Tasks 16–18 — crash recovery, retry, queue depth | 4 | `merged` | [#11](https://github.com/Ashutosh6393/enumerator/pull/11) |

**Slice 1 ships a public unauthenticated endpoint with no rate limit.** It must not be
deployed anywhere reachable until slice 2 lands. See the risk table in `design.md` — the
alternative is reordering slices 1 and 2, which is the human's call at the gate.

---

## Blocked

**Nothing is blocked.** Slices 1, 2, 2b and 3 are all merged — slice 3 as
[#9](https://github.com/Ashutosh6393/enumerator/pull/9) on 2026-07-29, tasks 12–15.

> **This table said "at the human gate" with an empty PR column for a day after #9 merged**, and
> an agent resuming the feature read it and reported slice 3 as unmerged. `implementation.md` is
> the source of truth for state, so a stale row here is not a cosmetic problem — the merge is the
> one event that has no commit of its own to carry the update, which is exactly why it gets
> missed. **Update the PR slices table when a PR merges, not when the next slice starts.**

**Slice 3 needed a real Postgres and there was none** — no `DATABASE_URL`, no `psql`, no
Docker on the machine. Raised before any code was written rather than worked around, because
`CLAUDE.md` forbids mocking Postgres in these tests, so a mocked database would have produced
a green suite proving nothing. Answered on 2026-07-29: **Neon, with a separate branch for
tests** (`TEST_DATABASE_URL`), so the drain tests can truncate `raw_events` without touching
dev data. `packages/db/.env` is git-ignored and was written by the human, never read by an
agent.

**Task 14's `TEST_DATABASE_URL` gap was closed by the human on 2026-07-29 and task 14 is
done.** The env key now reaches `apps/worker`, `src/raw-events.repository.test.ts` boots, and
both cases pass. Kept on record because the shape recurs: every new workspace with database
tests needs its own `TEST_DATABASE_URL`, and an agent must not copy the value across from
another package's `.env` — that is reading and echoing a secret. Add the key **name** to the
new workspace's `.env.example` and ask.

### Open for the gate

**There is no CI in this repo.** No `.github/workflows`, and `CI/CD provider` is still
`undecided` in `tech-stack.yaml`. The import check in slice 2b works and fails correctly, but
**nothing runs it on a pull request**, so the ADR-005 tripwire does not block a merge yet.
`design.md`'s slice 2 acceptance criterion says "the import check fails CI" — the check will
exist once slice 2b lands; the CI does not exist at all. Worth settling before either PR is
called done.

### Resolved 2026-07-29 — the T-17 allowlist contradiction

Recorded because the reasoning matters more than the outcome.

`T-17` and this spec's `CLAUDE.md` said the route may import **only** the Redis client, the
visitor hash, the site cache, and the shared schema. The route reached eight imports:

| Import | On the allowlist? |
|---|---|
| `@enumerator/shared` | yes |
| `server/lib/redis` | yes |
| `server/lib/site-cache` | yes |
| `server/lib/visitor-hash` | yes |
| `server/lib/origin` | **no** |
| `server/lib/rate-limit` | **no** |
| `server/lib/client-ip` | **no** |
| `server/lib/env` | **no** |

All four unlisted ones are slice 2 modules that `design.md` planned by name, and `env` was
already imported for `getDailySalt` in slice 1. **The allowlist was written before slice 2's
modules were enumerated — it was never updated.** Writing the check against its literal wording
would fail CI on exactly the code the spec asked for.

What ADR-005 protects is not "four imports" — it is that the route never reaches Prisma, Better
Auth, or `src/server/{controllers,services,repository}`, the things that make extraction
expensive. **Answer: it is a deny-list.** ADR-005's own rule already says so ("must not import
anything from the rest of the app. No ORM, no auth code, no shared services"); the four-item
sentence beside it is illustrative and inconsistent with itself, since the ADR's Testing seams
section names only two of the four. **No ADR was superseded** — this settled which of ADR-005's
two phrasings binds. See `CLAUDE.md` for the full record.

### Resolved earlier

**Task 9 was blocked on the client-IP question and was unblocked on 2026-07-28**, before slice 2
started. The answer is Vercel: it overwrites `x-forwarded-for` at the edge to prevent spoofing,
so the value the route already reads is a platform guarantee rather than a client claim. See
[ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md). No attempts were consumed
while it was blocked, and slice 1's runtime behaviour did not change — task 8b only moves the
header read behind one accessor so the assumption has a single place to be reviewed.

Task 5 was blocked on a reachable Redis and was unblocked before slice 1 shipped. `REDIS_URL`
points at a hosted Upstash instance over `rediss://`; `PING`, `RPUSH`/`LLEN` and `LMOVE` all
behave normally, so the processing-list semantics ADR-004 depends on are available. No attempts
were consumed while it was blocked.

---

## Test revisions

Every deliberate change to a test, with justification. Written by the **test agent only**.
A revision on a task that was failing gets extra scrutiny from the human reviewer.

| Date | Test | Change | Why |
|---|---|---|---|
| 2026-07-28 | `visitor-hash.test.ts` — "the output never contains the IP address as a substring" | Removed a loop asserting each octet of `203.0.113.42` is absent from the digest. Kept the dotted-quad assertion. | The assertion could not hold against any correct implementation. A SHA-256 hex digest draws from `0-9a-f`, so the single-character octet `"0"` appears with probability ~98% — verified empirically against the real digest. It tested the character set of hex, not the privacy property. The dotted-quad form is what the spec actually promises. **Process note: this edit was made by the test agent during the VERIFY step and was initially reported as "byte-for-byte unchanged". It is recorded here retroactively by the coordinator. A revision must land as its own commit with justification — see `198a7ca`.** |
| 2026-07-28 | `event.test.ts` — "rejects a siteId containing a literal NUL" (T-25) | Changed `siteId: "site_abc\0123"` to `siteId: "site_abc\x00123"`. | `\0` immediately followed by a digit is a legacy octal escape, not NUL followed by the literal characters `1`, `2`, `3` — the string actually contained a newline (`\x0A`) before `3`, not a NUL. The test passed, but for the wrong reason, and the one case the guard exists for (a NUL byte, the exact character `visitorHash` joins its inputs with) was untested. `tsc --noEmit` flags this construct as `TS1487`; `bun test` does not, so the suite was green while the typecheck was red. `\x00` produces the intended byte unambiguously. The other NUL cases in the file (`\0/evil`, trailing `\0`, `\0a`, `\0(evil)`) are not followed by a digit, so they were not affected and needed no change. |
| 2026-07-29 | `route.test.ts` and `rate-limit.test.ts` — teardown only, no assertion changed | Removed `redis.disconnect()` from both `afterAll` blocks. | `redis` is a process-wide singleton (`server/lib/redis.ts`), shared across every test file in one `bun test` process. This was latent while `route.test.ts` was the only file touching Redis (it was always last to run). Adding `rate-limit.test.ts` exposed the race: whichever file's `afterAll` ran first closed the shared connection, and every Redis call after that in the other file failed with `Connection is closed.`. Confirmed `bun test` still exits cleanly without an explicit disconnect (no hanging socket, exit code 0, verified across three consecutive full-suite runs), so the fix is deletion, not a new shared-teardown mechanism. |
| 2026-07-29 | `site-cache.test.ts` — "resolves the site registered in env, carrying its expected origin" | Renamed the assertion from `site?.expectedOrigin === env.EXPECTED_ORIGIN` to `site?.registeredDomain === new URL(env.EXPECTED_ORIGIN).hostname`. | The old assertion could not catch the bug it was sitting next to: the route did `new URL(site.expectedOrigin).hostname` on **every request**, and `new URL()` throws on a bare-domain `EXPECTED_ORIGIN` (no scheme). That throw was swallowed by the route's own try/catch and returned 204 — identical to success — so a misconfigured origin silently dropped 100% of traffic with nothing failing loudly. Approved by the human as task 10b. The field carries a bare host now, derived once at module load in `site-cache.ts` instead of per-request in the route; `env.ts` gains boot-time validation that `EXPECTED_ORIGIN` is a real http/https URL, so a bad value crashes the server at startup instead of failing silently forever. The other two tests (unknown site ID, empty string) were unaffected and left unchanged. |
| 2026-07-29 | `drain.test.ts` (task 15, T-18) — fixture and scoping, no property-level assertion changed | The `eventId` fixture was `${eventIdPrefix}${index}` (a `t-18-<runId>-` prefix, mirroring `raw-events.repository.test.ts`); changed every event's `eventId` to a real `crypto.randomUUID()`, and moved run-scoping from an `eventId` prefix to a unique `siteId` per run. Cleanup and the final row-count query were changed to match (`where: { siteId }` instead of `where: { eventId: { startsWith: ... } }`). | The coder's implementation calls `BufferedEventSchema.parse()` on the fixture (correctly — see below), and `IngestEventSchema.eventId` is `z.string().uuid()`. A prefixed string like `t-18-<runId>-0` is not a valid UUID, so the fixture failed schema validation before `drain()` was ever reached — the test never got past module load. `raw-events.repository.test.ts` gets away with the same prefix trick only because `insertRawEvents` never validates; it inserts a plain text column. `siteId` carries no format constraint beyond "no control characters" (`errors-and-validation.md`), so it is the field with room for a run-scoping prefix. The `BufferedEventSchema.parse()` guard on the fixture itself was kept, not removed — it is what caught this, and it is what pins the fixture to the shape the route actually writes. Also bumped the test's own timeout from 5s (bun default) to 60s: `drain()` does one Redis round trip per entry (LMOVE, then LREM — see `drain.ts`'s insert-before-LREM note) rather than a single batched call, which is ~200 round trips over the hosted Upstash instance for a batch of 100. `design.md`'s own "integration tests cross the internet" note already flags this as a reason to raise a *test's* timeout rather than loosen the production `commandTimeout`. |

---

## Session notes

Newest first. Keep entries short — this is a handoff, not a diary.

### 2026-07-30 — slice 4 complete, at the human gate

- **Done: tasks 16, 17, 18**, one attempt each. `4975672`, `9df2f21`, `ea9ad6d` on
  `feat/worker-resilience`, based on `origin/main`. **Every task in this spec is now `done`.**
- **State:** 91 test declarations (was 84). Whole-repo `bun run test` 4/4, `turbo run typecheck`
  4/4, `docs:check` in sync, `check-test-count.sh` clean. **No test revisions this slice.**
- **4 non-test source files, 140 insertions / 18 deletions** — inside the 5–7 file / 500-line
  limit. Two of those files were not in slice 4's stated blast radius; both widenings were
  raised, not assumed. See the task notes above.
- **All six new tests passed on arrival, so all six were proved by mutation and reverted.**
  This is now the fourth consecutive slice where the red step was structurally unavailable —
  new module, new export, `Cannot find module`. Worth accepting as the norm for this spec
  rather than re-discovering it each time: **when the seam does not exist yet, plan for a
  mutation instead of a red.**
- **Three of this slice's four defects were in `index.ts`, the one file with no test IDs
  against it, and a second reader found all three** (a spin loop against per-command-billed
  Upstash, a shutdown that abandoned an in-flight cycle, and depth logging that went silent on
  a steady backlog). The author's own verification passed in every case. That is the argument
  for reading the untested file rather than trusting its test count.
- **The graceful shutdown path is still unverified on a real host.** Windows cannot deliver
  SIGTERM/SIGINT to another process in a way a handler observes (task 13's notes), so the
  handlers are exercised only by an in-process `emit`. Confirm on the Fly Machine.
- **`implementation.md`'s own header and PR slices table were stale when the summary was
  written** — they still said slice 4 was `pending` while the task rows said `done`. Caught by
  the summary-writer, not by any check. Same failure the note under **Blocked** already
  records: bookkeeping that no commit naturally carries is the bookkeeping that rots.

### 2026-07-30 — worker hosting settled, slice 3 raised as a PR

- **The worker runs on Fly, as a persistent Machine.**
  [ADR-016](../../docs/adr/016-fly-machines-for-the-worker.md), `tech-stack.yaml` v6.
  `where the worker process runs` is gone from `undecided`; **`CI/CD provider` is now the only
  hosting-adjacent entry left there.**
- **This unblocks task 17 and fixes its shape.** Growing in-process backoff, count in the loop.
  The decision was made *on* that question — Vercel Cron was the real alternative and lost
  because making the schedule the retry forces the failure count into Redis or Postgres.
- **Docs-only change, no source touched.** Verified: the diff adds no file under `apps/` or
  `packages/`. It ships as its own PR ([#10](https://github.com/Ashutosh6393/enumerator/pull/10),
  slice 3b) rather than inside slice 3, because **slice 3 had already merged as
  [#9](https://github.com/Ashutosh6393/enumerator/pull/9) the day before** — the PR slices table
  still said `in progress`, see the note under Blocked.
- **A gap was found and closed while writing the index: `docs/adr/README.md` never listed
  ADR-015.** It has been out of date since 2026-07-28. Both 015 and 016 are in the table now.
  Worth noting that the index is hand-written Tier 2 prose, not a generated block, so
  `docs:check` was never going to catch this — the only thing that catches it is someone adding
  the next ADR and looking.
- **Fly's signal behaviour was read, not recalled**, because task 13's shutdown handlers depend
  on it and Windows could never exercise them. Fly sends `kill_signal` (default SIGTERM) to
  PID 1 then SIGKILL after `kill_timeout` (default 5s); `fly machine stop` defaults to SIGINT.
  `index.ts` handles both, so both paths work — but **only if the entrypoint is PID 1 or
  `exec`s**, which is the trap worth remembering when the deploy config is written.

### 2026-07-30 — the two gate findings fixed

Both were raised at the slice 3 gate as deliberate non-fixes. The human asked for both.

- **`drain` is pipelined. ~200 Redis round trips per cycle became 3.** `LLEN` to size the
  batch, one pipelined batch of `LMOVE`, one pipelined batch of `LREM`. **Worker suite: 69s →
  7s.** All four drain tests pass unchanged, which is the point — this is a performance change
  with no behaviour change.
  - **Semantics are preserved because a pipeline batches delivery without merging commands.**
    Each `LMOVE` still executes atomically server-side, which is the only reason `LMOVE` was
    chosen over `LPOP` + `RPUSH` — the latter is one command shorter and loses any entry that
    dies between the two.
  - **A failed command in a pipeline does not reject `exec()`**; ioredis returns one
    `[error, result]` pair per command. `throwFirstError` rethrows the first, because the
    sequential loop it replaced threw at the first failure, and whatever was already moved
    stays on the processing list — the same recoverable state as before.
  - **The batch is sized from `LLEN` rather than sent blind at `MAX_BATCH_SIZE`.** Sending 100
    LMOVEs regardless would make every idle cycle cost 100 no-op commands, and a persistent
    loop polling an empty queue is the common case. The read is deliberately racy: a queue that
    grew waits for the next cycle, and one that shrank returns nulls that get filtered. Neither
    can exceed the bound.
  - **T-21's mutation was re-run, because the bound is now enforced by different code.**
    Replacing `Math.min(queueDepth, MAX_BATCH_SIZE)` with `queueDepth` still fails T-21 at
    250-vs-100. A performance rewrite that moves a guard has to re-earn the guard's test.
- **The whole-repo flake is fixed, and the original diagnosis was partly wrong.** Root `test`
  now runs `turbo run test --concurrency=1`. **But serializing is not what fixed it — the
  pipelining was.** Measured after pipelining: **3/3 green serialized (~19s) and 3/3 green
  parallel (~10s)**. `drain` holding ~200 round trips open against Upstash for ~60s was
  starving its parallel neighbours; at 7s the contention window mostly closes.
  - **Serialization was kept anyway, on purpose.** The cause is structural, not fixed: the
    shared hosted Neon branch and Upstash instance are still single resources, and **slice 4's
    T-22 deliberately makes Postgres unreachable** — precisely the test that will disturb a
    parallel neighbour. ~9s of wall time is cheap against a suite nobody trusts.
  - **The flag cannot be pinned in `turbo.json`** — concurrency is a CLI flag, not a task
    field. `bun x turbo run test` still runs parallel and can still flake. Use
    `bun run test` from the root. Noted in `turbo.json` beside the task.
  - Worth remembering as a method point: the fix was verified by measuring *both*
    configurations rather than by applying two changes and declaring victory. Had that not
    been checked, the flake would be credited to the wrong change, and the next person to hit
    it would tune concurrency instead of looking at round trips.

### 2026-07-29 — task 15 done, slice 3 complete

- **Done: task 15** (attempt 1/3). `drain(redis, prisma, queueKey)` in `apps/worker/src/drain.ts`:
  LMOVE up to 100 entries onto a companion processing list, re-validate each with
  `BufferedEventSchema`, insert via task 14's `insertRawEvents`, then LREM only what was
  inserted. Insert-before-LREM is the ordering that makes the pipe at-least-once; reversing it
  would drop any entry that died between the two.
- **The queue key moved to `packages/shared` first, as its own commit** (`4edc35b`). It names a
  list that two processes agree on without importing each other, so a copy in each app could
  drift silently — and the worker's own tests would keep passing against the worker's own
  constant while production ingest wrote to a list nothing drained. **This widens slice 3's
  stated blast radius**, which says "no changes under `apps/web`". Raised at the point it was
  reached and answered by the human rather than assumed. `apps/web` re-exports from the same
  path, so no importer there changed and the import tripwire is still clean.
- **The processing list key is derived per call (`${queueKey}:processing`), not a shared
  constant.** The tests pass a disposable per-run queue key, and the processing list has to stay
  scoped alongside it or concurrent runs would consume each other's entries.
- **Every test in this task passed on arrival, so every one was proved by a reverted mutation.**
  The red step was structurally unavailable: cycle 1's only red was `Cannot find module
  './drain'`, which is the *broken* red task 12's note already warned about, and by cycle 2 the
  implementation was complete. Mutations, each reverted immediately:

  | Mutation to `drain.ts` | Test that caught it | Failure |
  |---|---|---|
  | `insertRawEvents(prisma, rows.slice(0, 3))` | T-18 | 3 rows, expected 100 |
  | `receivedAt: new Date()` instead of `new Date(event.receivedAt)` | T-19 | **200 rows, expected 100** |
  | `for (;;)` instead of `for (i < MAX_BATCH_SIZE)` | T-21 | 250 consumed, expected ≤100 |
  | `JSON.parse(raw)` instead of `safeJsonParse(raw)` | malformed-entry | `SyntaxError` thrown out of `drain` |

  **The T-19 mutation is the one that matters.** Re-stamping `receivedAt` in the worker produced
  200 rows from 100 events — the exact silent double-counting `design.md` calls the
  highest-consequence detail in the spec. That test earns its place.
- **A real bug was found by review and fixed: `JSON.parse` was unguarded.** The code carried a
  comment claiming a malformed entry could never wedge the cycle, but only Zod failures were
  caught. A syntactically invalid entry threw out of `drain` *before* the LREM, so it stayed on
  the processing list and would be re-read and re-thrown on every later cycle — forever. Wrapped
  in `safeJsonParse`, which returns `undefined` so both failure modes fail on one path. A comment
  claiming a safety property the code does not have is worse than no comment.
- **The malformed-entry test has no test ID in `design.md`, deliberately and on record.** It was
  added because task 15's own description requires re-validating the payload on process, and that
  requirement had no test. `design.md` says a behaviour with no listed ID does not get built — but
  the behaviour was already mandated by the task, so the gap is in the test table, not the code.
  **Worth adding an ID for at the gate.**
- **The coder agent stopped instead of editing a test, correctly.** It found that
  `BufferedEventSchema` requires `eventId` to be a UUID while the fixture used a `t-18-<runId>-`
  prefix for `startsWith` cleanup — the two cannot both hold. It reported rather than
  papering over it, and the test agent re-scoped the run onto `siteId` (no format constraint).
  Recorded in the Test revisions table. `raw-events.repository.test.ts` gets away with the prefix
  only because `insertRawEvents` never validates.
- **Two things were raised for the gate and then fixed on instruction** — see the
  2026-07-30 note above. `drain` now costs 3 Redis round trips per cycle instead of ~200,
  and the whole-repo suite is green three runs in a row. Both were originally left out of
  this task deliberately, as optimisation `design.md` does not ask for.
- State: **84 test declarations** (was 80). `bun x turbo run typecheck` 4/4 clean.
  `docs:check` in sync. `check-ingest-imports` clean. Worker suite 6 pass / 0 fail.

### 2026-07-29 — task 14 done

- **Done: task 14** (attempt 1/3). `TEST_DATABASE_URL` was added to `apps/worker/.env` by the
  human, which was the only thing the task was waiting on. No source change was needed —
  `insertRawEvents` was already written when the previous session halted.
- **The tests passed on arrival, so they were proved by mutation rather than accepted.** A test
  that has never been seen to fail is not evidence, and this task never had a genuine red step:
  code and test were written together in the halted session and the test could not run at all
  until the env key arrived. Two mutations, each reverted immediately:
  - Deleting `ON CONFLICT (event_id, received_at) DO NOTHING` → the replay test fails with
    `23505 duplicate key value violates unique constraint "raw_events_pkey"`. This is the
    stronger of the two: it proves the composite key is really enforced *and* that the
    conflict-ignore is what makes a replayed batch safe.
  - Truncating the insert to `events.slice(0, 1)` → the batch test fails `Expected length: 100
    / Received length: 1`. Without this, a repository that inserted one row would have passed.
- **T-18 and T-19 are only half-covered here, deliberately.** `design.md` words both through
  the queue ("100 entries on the queue → run drain"). Task 14 has no drain, so it inserts the
  batch directly and asserts the row count. **Task 15 must complete both through the real queue
  seam** — do not read these two IDs as finished. T-23 stays where it is, in
  `packages/db/src/raw-event.test.ts`; it is not repeated in the worker.
- **`turbo run test` is now intermittently red, and it is not a code failure.** Three
  workspaces (`@enumerator/db`, `@enumerator/worker`, `web`) run in parallel against the same
  hosted Neon branch and the same hosted Upstash instance, and bun's default 5s per-test
  timeout is tight for a cold connection crossing the internet. Observed across three full
  runs: one clean 4/4, one where `@enumerator/db`'s T-23 timed out at 5021ms, one where T-23
  timed out *and* a `web` rate-limit test failed on `[redis] connect ETIMEDOUT`. Each suite
  passes alone, every time — `packages/db` in 3.7s, `apps/worker` three times consecutively.
  **Not fixed here: it is outside task 14's blast radius and the plausible fixes are a repo-wide
  turbo concurrency setting or per-test timeouts in test files, neither of which is this task's
  to make.** Raised for the gate. Until it is settled, a red `turbo run test` needs the failing
  workspace re-run alone before it is believed — which is exactly the habit a flaky suite
  destroys, so this should not be left long.
- **`turbo.json`'s uncommitted comment deletion was reverted, not carried.** The comment
  explaining why the `test` task is never cached is back. It predated this session, was nobody's
  intended change, and would otherwise have ridden into this commit unexplained — and it
  documents the reason the suite above cannot simply be cached green.
- State: 80 test declarations (unchanged — task 14's two tests were already written and counted
  at the baseline). `bun x turbo run typecheck` 4/4 clean. `turbo run test` green on a clean run,
  see the flake note above.

### 2026-07-29 — task 13 done

- **Done (attempt 1/3).** No test IDs map to this task, so there was no red step and no
  test-agent sign-off in the usual sense — with no tests to run, the gate was instead:
  `turbo run typecheck` clean across all four workspaces, the full suite still green, and
  the boot behaviour checked by running the process. Recorded plainly because "done with
  no test agent involved" is a weaker claim than the other `done` rows in the table, and
  a reader should not have to guess which kind they are looking at.
- **Verification performed by the coordinator after the coder's report:**
  - Fail-fast confirmed by running the entry point from a directory with no loadable
    `.env` (Bun reloads `apps/worker/.env` from disk, so unsetting shell vars proves
    nothing — the earlier attempt to test it that way was invalid). Exit code 1, ZodError
    naming both missing vars, no other output.
  - The signal finding was reproduced independently with a minimal probe carrying the same
    handler shape and nothing else. It hung identically, confirming the limitation is the
    OS and not this code.
- New: `apps/worker/package.json`, `tsconfig.json`, `.env.example`, `src/env.ts`,
  `src/index.ts`. Workspace registration needed no root `package.json` edit — `apps/*`
  already globbed it; `bun install` and `turbo run typecheck` both list
  `@enumerator/worker` without any other change. `bun.lock` updated by `bun install` (17
  lines, new workspace entry only).
- `env.ts` mirrors `apps/web/src/server/lib/env.ts`'s pattern: Zod, parsed once at
  import. Only `DATABASE_URL` (pooled Neon string) and `REDIS_URL` — nothing else reads
  env yet, so nothing else is declared.
- `index.ts` builds the persistent-loop shape settled for this task (see the note below
  the task table): parses env at import (fail fast), logs on start, registers
  `SIGINT`/`SIGTERM` handlers that log and resolve a promise the module `await`s at
  top level, which is what keeps the process alive — plain `process.on()` registration
  does **not** keep Bun's event loop open by itself, discovered while testing (see
  below). No drain loop body — task 15 owns that.
- **A real bug caught by testing, not by inspection:** the first version of `index.ts`
  registered the signal handlers but had nothing else to keep the event loop alive, so
  the process exited (code 0) within ~1 second of boot on its own — it never actually
  waited for a signal. `time bun run src/index.ts` measured ~0.98s wall time against a 3s
  window, which is what exposed it. Fixed by `await`-ing a promise that only the
  shutdown handler resolves. This is worth flagging because the "boots and stays alive"
  requirement is exactly the property a quick manual glance at the file would have
  missed — it looked complete without ever blocking.
- **Windows can't verify the SIGTERM/SIGINT round-trip on this machine, and that is an
  OS limitation, not a code question.** Node's own docs: SIGTERM is not interceptable on
  Windows — it terminates the process unconditionally — and SIGINT only reaches a
  registered handler through a real console Ctrl+C event, not a signal sent
  programmatically to another process. Verified this three ways: (1) `kill -SIGINT`/
  `-SIGTERM` via git-bash against the real Windows PID (found via `ps aux`'s WINPID
  column) terminated the process without the handler's log line ever printing; (2)
  `Bun.spawn(...).kill("SIGTERM"/"SIGINT")` gave the same result — exit code 143/130,
  the *un*caught signal codes, with no handler output; (3) emitting the same event
  in-process (`process.emit("SIGINT")`, no OS involved) hit the handler immediately and
  exited 0 as designed, isolating that the handler logic itself is correct and the gap
  is OS signal delivery, not the code. What I could verify cleanly: the process starts,
  logs, and stays running for the whole of a 3-second window before an external
  `timeout` kill (`real 0m3.2s`, `exit 124`), i.e. it is genuinely long-lived. The
  graceful-exit path will need re-confirming on whatever host slice 4 actually deploys
  to (still `undecided` in `tech-stack.yaml`) since that is where SIGTERM has its normal
  POSIX meaning.
- `turbo.json`'s pre-existing uncommitted diff (a comment removed from the `test` task)
  predates this session and was not touched.
- `bun run lint` fails at the repo root and in `packages/db` identically
  (`command not found: biome`) — pre-existing, unrelated to this task, not fixed here.
  Confirmed against `HEAD~1`: the root `lint` script already read `biome check .` while
  `biome` is only a devDependency of `apps/web`, so it has never resolved from the root.
  **Reported rather than fixed** — it is outside this slice's blast radius.
- **`apps/worker` has no `test` script yet, deliberately, and task 14 must add it back.**
  The coder's scaffold included `"test": "bun test"`, which broke `turbo run test`
  repo-wide: Bun exits 1 on `0 test files matching` when a package has no tests, so the
  whole suite went red the moment an empty workspace joined it. Removed rather than
  papered over — the alternatives were a placeholder test asserting nothing, or a
  `|| true` that would swallow real failures later. **Task 14 adds the first worker test
  (T-18/T-19) and must restore the script in the same commit**, or those tests will exist
  and silently never run, which is worse than not having them.
- **One dead branch removed.** `index.ts` logged
  `redis=${env.REDIS_URL ? "configured" : "unconfigured"}`, but `EnvSchema` already
  guarantees `REDIS_URL` is a non-empty string, so the false arm was unreachable. Removing
  it orphaned the `env` binding, so the import became a side-effect-only `import "./env"`
  — **which is load-bearing**: it is what performs the boot-time validation. Commented
  accordingly, because a side-effect import is exactly the thing a future tidy-up deletes.
  Re-verified fail-fast after the change.
- The `if (shuttingDown) return;` guard was reviewed and **kept**. It is not dead: SIGINT
  followed by SIGTERM is reachable, and while resolving the promise twice is harmless, the
  guard stops a duplicate shutdown log.
- State: `bun x turbo run typecheck` — 4 tasks, all clean, `@enumerator/worker` included.
  `bun x turbo run test` — 3 tasks green (`@enumerator/db` 2, `@enumerator/shared` 29,
  `web` 44); `@enumerator/worker` correctly has no test task yet.

### 2026-07-29 — task 12 done, slice 3 started

- **Done: task 12** (attempt 1/3). `packages/db` exists: `RawEvent` per `design.md`,
  `prisma migrate dev --name create_raw_events` against the dev branch, then
  `PRISMA_TARGET=test prisma migrate deploy` against the test branch. Migration SQL
  confirms `CONSTRAINT "raw_events_pkey" PRIMARY KEY ("event_id","received_at")`.
  `src/client.ts` is the package's single public entry — `createPrismaClient(connectionString)`
  plus re-exported types, **no module-load-time singleton** (slice 1's shared-client
  teardown race is on record in the Test revisions table; don't reintroduce it).
- **Prisma 7 is not the Prisma in your training data.** Three breaking differences, all
  verified against the docs rather than assumed:
  - Generator is `provider = "prisma-client"` with an explicit `output`, not `prisma-client-js`.
  - **A driver adapter is mandatory.** `new PrismaClient({ adapter })` with `PrismaPg`
    from `@prisma/adapter-pg`; a bare `new PrismaClient()` does not connect.
  - **`url` and `directUrl` are gone from `schema.prisma`.** Connection config moved to
    `prisma.config.ts`, whose datasource has only `url` and `shadowDatabaseUrl` — there
    is no `directUrl` concept at all. `tech-stack.yaml`'s "pooled for the app, direct for
    migrations" rule still holds, but the mechanism differs from what `design.md`
    describes. `PRISMA_TARGET=test` switches the CLI to the Neon test branch.
- **Import the generated client as `../generated/prisma/client`, never the bare
  directory.** Prisma 7 emits no `index.ts`, so `../generated/prisma` does not resolve.
  The first fix attempted was a post-generate script writing an `index.ts` shim; it was
  removed. The generated `client.ts` header says outright "🟢 You can import this file
  directly", so the shim solved a problem that did not exist — and it wrote into a
  generated directory (`CLAUDE.md` rule 4) and broke silently for anyone running
  `prisma generate` directly instead of via `db:generate`.
- **T-23's red step was weak, and the test was strengthened rather than dressed up.**
  The first red failed on `Cannot find module`, which is a broken red, not a genuine one
  — it would have failed identically whether the key was composite or not. Worse, T-23 as
  originally written (two rows, differing `received_at`, both persist) **also passes
  against a table with no primary key at all**. A second assertion was added: an
  identical `(event_id, received_at)` pair must be rejected. The two together pin the key
  exactly — the first rules out `event_id` alone, the second proves the composite key is
  enforced.
- **Two traps for the next person writing Prisma tests here:**
  - `expect(...).rejects` does **not** work on Prisma calls. Prisma returns a custom
    `PrismaPromise`, which bun:test's matcher does not recognise as awaitable. Use
    `try/catch` and assert on a boolean.
  - Give each test its own `eventId`. Arrange steps collide with the previous test's rows
    otherwise, because `afterAll` has not run yet.
- **A `pg-connection-string` deprecation warning prints on every DB test run** —
  `sslmode=require` is now treated as an alias for `verify-full`. Noise, not a failure,
  but it will get louder. Not fixed here: it lives in the connection string, not the code.
- State: 78 test declarations (was 76), `@enumerator/db` 2 pass, `web` 44 pass,
  `@enumerator/shared` 29 pass. `turbo run typecheck` and `turbo run test` both clean.

### 2026-07-29 — task 11 coded, awaiting test agent sign-off

- **Coded (attempt 1/3), not yet marked `done`** — that's the test agent's call.
  `scripts/check-ingest-imports.ts` exports the pure `findForbiddenImports(entryFilePath)`,
  reading source text with `node:fs` and never importing/executing `route.ts`. Regex-based
  (no AST dependency, per `tech-stack.yaml` rule 4), follows relative imports transitively
  with a `visited` set guarding cycles, checks non-relative specifiers against the deny-list
  without descending into `node_modules`.
- Deny-list, not the old allowlist — matches the 2026-07-29 decision already recorded in this
  spec's `CLAUDE.md`. Blast radius stayed inside `scripts/check-ingest-imports.ts` (new),
  `turbo.json`, root `package.json` — the route itself was not touched.
- `bun test scripts/check-ingest-imports.test.ts` — 3 pass, including the real-route
  regression guard (0 violations against `apps/web/src/app/api/e/route.ts` today).
- Turbo wiring: `turbo.json` gained `"//#check-ingest-imports"` (a **root-only** task —
  the checker isn't per-workspace, so it needed the `//#` prefix; a bare
  `"check-ingest-imports"` key silently ran 0 tasks against `//`, `@enumerator/shared`,
  `@enumerator/typescript-config`, `web` since none of those `package.json`s had a matching
  script). Root `package.json` gained a **direct** script, `"check-ingest-imports": "bun run
  scripts/check-ingest-imports.ts"` — not a `turbo run` wrapper, since that script is what
  turbo's root task invokes and wrapping it would recurse.
- `apps/web`: `bun test` (44 pass) and `bun x tsc --noEmit` (clean) both unaffected — no
  `apps/web` source was touched.

### 2026-07-29 — tasks 7–10 done, task 11 blocked

- **Done:** tasks 7, 8, 8b, 9, 10. Slice 2 is complete except the import check.
- **State:** 67 test declarations (was 38 at slice 1's merge), `apps/web` 42 pass,
  `packages/shared` 29 pass, both typecheck clean, `docs:sync` clean.
- **Task 11 is blocked on the T-17 allowlist contradiction** — see Blocked above. Do not write
  the check until it is settled; the literal allowlist would fail CI on the spec's own design.
- **`env.ts` was modified, which is outside slice 2's stated blast radius.** It gained
  `RATE_LIMIT_PER_SITE` (600) and `RATE_LIMIT_PER_IP` (120), with defaults, because neither
  `design.md` nor ADR-008 ever states a limit figure. Defaults were chosen over required vars so
  a fresh clone runs unchanged. **The numbers are starting guesses and want a real answer.**
- **Rate-limit tests seed the counter rather than driving it.** Firing N+1 requests at a hosted
  Redis is impractical for any production-sane limit, and capping the limit at a test-shaped
  number would let the test dictate production config. Seeding to `limit` and to `limit - 1`
  tests the same property, is fast, and survives a retune. The `limit - 1` case matters: without
  it, a limiter that refused *everything* would pass.
- **T-15 is tested narrower than it is written, deliberately.** It says "one IP across two site
  IDs", but `resolveSite` knows only one site (ADR-011) and the site check runs *before* the
  rate limit, so a second site ID never reaches the limiter. The test resets the per-site counter
  between requests while leaving the per-IP counter alone, which proves the per-IP limit is not
  piggybacking on the per-site one. **Revisit when the `sites` table lands at build step 5.**
- **T-16 is proved properly, not by proxy.** `spyOn(visitorHashModule, "visitorHash")` does
  intercept the route's call, so the test asserts the hash is genuinely never invoked for an
  over-limit request, rather than inferring it from an empty queue.
- **A fragility worth fixing:** `route.ts` does `new URL(site.expectedOrigin).hostname` on every
  request. `new URL` throws on a bare domain, and that throw lands in the route's catch → 204 →
  event dropped. A misconfigured `EXPECTED_ORIGIN` would silently discard **all** traffic. It
  should be normalised once at the boundary (`env.ts` at boot, or `site-cache.ts`), not per
  request in the route. Left alone because fixing it changes `site-cache.test.ts`, which is a
  deliberate test revision and needs its own decision. Also note `expectedOrigin` holds a full
  origin while `originMatches` wants a bare host — the field name and the consumer disagree.
- **Test teardown revision on record** — see the Test revisions table. Two files were
  disconnecting the shared Redis singleton.

### 2026-07-28 — slice 2 started, IP question answered

- **Unblocked task 9.** Hosting is **Vercel**
  ([ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md), `tech-stack.yaml` v5).
- **The header slice 1 already reads is the correct one.** Vercel's
  [request headers docs](https://vercel.com/docs/headers/request-headers) say it overwrites
  `x-forwarded-for` and does not forward external IPs, expressly to prevent spoofing. No runtime
  change to slice 1 — the fix was writing the trust assumption down, not changing the value.
- **`x-vercel-forwarded-for` is a trap.** The name reads like the hardened version; it is the one
  Vercel does *not* overwrite when a proxy sits on top. It was proposed and rejected after
  reading the docs. Do not "improve" `client-ip.ts` onto it.
- **Vercel Enterprise's "trusted proxy" add-on would silently undo this.** Not on the plan;
  enabling it supersedes ADR-015.
- **New task 8b** — `client-ip.ts`, the single reader of the header. Slice 2 is now 6 files.
- **Where the worker runs is still open** and is now the only `hosting` entry left in
  `tech-stack.yaml` → `undecided`. Vercel's request model does not fit a persistent drain loop.
  Task 13 still has to raise it.

### 2026-07-28 — slice 1 complete

- **Done:** task 5. Slice 1 is finished and at the human gate. 42 tests, all green.
- **Task 5 ran in three cycles, one attempt each:** T-05 (route exists, valid event enqueued),
  T-08 (8192-byte cap), then T-04/T-06/T-07/T-09 together.
- **Only T-05 and T-08 were genuine red.** The other four describe behaviour cycle 1 already
  produced — Zod's default strip, the try/catch, and `receivedAt` being required by
  `BufferedEventSchema`. They passed on arrival. Rather than pretend otherwise, each was
  checked for vacuousness, and the two highest-consequence ones were proved by **mutation**:
  hard-coding `receivedAt` to a fixed date fails T-06, and replacing the visitor hash with the
  padded IP fails T-04. Both mutations were reverted. This is worth knowing before slice 2 —
  building a whole happy path in one cycle costs you the red step on everything that falls out
  of it.
- **Body size cap is 8192 bytes**, enforced twice: a cheap `Content-Length` short-circuit, then
  a real `Buffer.byteLength` measurement of the body actually received, because
  `Content-Length` is client-supplied and can be absent or false.
- **Client IP comes from `x-forwarded-for`, first hop.** Not specified in `design.md` — see
  Deferred work in `summary.md`. It is revisited when hosting is decided.
- **`bun run test` at the repo root is broken and was deliberately left broken.** Bun only
  loads `.env` from the cwd, so the root suite cannot see `apps/web/.env`, and the route test
  imports `env.ts` which parses at import time. Verified fix: root `package.json` →
  `"test": "bun test --env-file=apps/web/.env"` (42 pass; Bun ignores a missing env-file, so a
  fresh clone still runs). Root `package.json` is **outside slice 1's blast radius**, so this
  is a decision for the gate, not a change to make quietly. Until then, run tests per
  workspace: `cd apps/web && bun test`.
- **The coder agent twice committed source without its test file**, leaving `route.test.ts`
  untracked. Both commits were corrected before push. Check `git show --stat` after any coder
  commit.

### 2026-07-28

- **Done:** tasks 1, 1b, 2, 3, 4, 6. Slice 1 is complete except task 5 (the route).
- **State:** 36 tests, all green. `apps/web` and `packages/shared` typecheck clean.
- **Task 5, cycle 1 (T-05):** `route.ts` created — parse with `IngestEventSchema`, build the
  `BufferedEventSchema` payload (`receivedAt` stamped here, `country: null`, IP hashed via
  `visitorHash` and never put in the payload), `RPUSH` to `INGEST_QUEUE_KEY`, always return
  204. Errors (parse failure, Redis down) are caught and logged by message only, still 204.
  T-05 passes; `tsc --noEmit` clean. T-04, T-06, T-07, T-08, T-09 (size cap, malformed body,
  origin, etc.) are out of scope for this cycle per the coder's task brief — later cycles.
- **Next:** rest of task 5's test cases. Redis is available, so nothing blocks it. Read
  `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/route.md` first —
  route handlers take a plain `Request`, and this route has no dynamic segment so it needs no
  `context`/`params` argument.
- **Watch out for:**
  - **`turbo run` works on this machine.** `bun x turbo run typecheck` succeeds (2 packages,
    ~5s). The old "Known environment problem" in `design.md` and the 2026-07-27 note below are
    both stale; `design.md` has been corrected.
  - **Redis is hosted (Upstash, `rediss://`), not local.** Integration tests cross the internet.
    If they flake against the 1s `commandTimeout` in `lib/redis.ts`, raise the timeout in the
    *test* setup — do not loosen the production client, whose fail-fast behaviour ADR-004
    requires.
  - **Two test revisions are on record.** See the table above. One was made during VERIFY and
    initially reported as "byte-for-byte unchanged", which is worth remembering when reading any
    agent's claim that a test file is untouched.
  - **`bun test` green does not imply `tsc` green.** Bun's transpiler does not enforce every TS
    diagnostic — a legacy octal escape sat in a test file passing under `bun test` while
    `tsc --noEmit` failed on it. Run both.
  - **`.claude/hooks/check-test-count.sh` was counting `node_modules`** and has been fixed with
    `--exclude-dir=node_modules`. It reported 1881 against a real 32, which meant deleting every
    project test would still have passed the check. Baseline re-recorded at 32; verified it now
    exits 2 on a simulated drop. It still counts *declarations*, so a `test.each` block reads as
    one — 32 declarations run as 36 tests.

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
