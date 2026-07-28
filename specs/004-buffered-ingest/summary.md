# Buffered Ingest — Summary

Written for a **human**, at the point a PR slice is complete — before the PR is raised and
before any automated review has run. It must stand on its own.

Read this, then the diff, then approve the PR.

- **Slice:** 1 of 4 (**complete**) · **Branch:** `feat/buffered-ingest`
- **Spec:** `design.md` · **ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Tasks:** 1, 1b, 2, 3, 4, 5, 6 — all `done`
- **Tests:** 32 → 38 declarations (`check-test-count.sh` exit 0, nothing dropped), running as
  **42 tests, 0 failures**. **Test revisions this slice: none.**
- **Size:** 7 source files, 369 lines added / 10 deleted, excluding tests, docs and specs.
  Limit is 5–7 files / 500 lines — at the file ceiling, well under the line one.
- `bun x tsc --noEmit` clean in `apps/web` and `packages/shared`. `bun run docs:check` clean.

---

## TL;DR

**A pageview from a real page now lands on the Redis queue.** That was slice 1's acceptance
test, stated in `design.md`, and it now passes.

The route (`apps/web/src/app/api/e/route.ts`) is the piece that was missing at the last gate.
It validates the body, turns the IP into a hash and throws the IP away, pushes the result onto
Redis, and always answers 204 with an empty body — success, malformed input, oversized body,
and Redis being down all look identical from outside.

**This is also the endpoint `design.md`'s risk table warns about: public, unauthenticated, no
rate limit.** Read "The deployment risk" below before this goes anywhere reachable.

---

## What changed

| File | Reason |
|---|---|
| `packages/shared/src/event.ts` | `IngestEventSchema` (what the browser sends) and `BufferedEventSchema` (what goes on the queue — the former plus `receivedAt`, `visitorHash`, `country`, `userAgent`). Every string field rejects C0 control characters and `DEL`: this is the boundary guard the hash's `\0` join depends on (task 1b, T-25). |
| `packages/shared/package.json` | New cross-app package so `apps/web` and, later, `apps/worker` share one schema instead of two that drift. |
| `apps/web/src/server/lib/env.ts` | Zod-parses `REDIS_URL`, `DAILY_SALT`, `SITE_ID`, `EXPECTED_ORIGIN` at import time, so a missing value kills the process at boot rather than on the first request. `getDailySalt()` is the single accessor, so build step 8 can swap the salt's source to Redis without touching the hash or the route. |
| `apps/web/src/server/lib/redis.ts` | The one shared `ioredis` client (ADR-014). 1s connect and command timeouts plus bounded retry, so Redis being down fails fast instead of holding a browser request open. Cached on `globalThis` outside production because `next dev` re-imports on every edit and would otherwise exhaust a hosted connection cap. Exports `INGEST_QUEUE_KEY`. |
| `apps/web/src/server/lib/visitor-hash.ts` | Pure `(salt, ip, userAgent, siteId) → sha256 hex`. No env, no Redis, no clock inside it. Inputs are joined with `\0` so `("ab","c")` and `("a","bc")` cannot collide — safe only because the schema forbids `\0` inside any field. |
| `apps/web/src/app/api/e/route.ts` | **New this slice.** Order: `Content-Length` short-circuit → real byte-length check → `JSON.parse` → `IngestEventSchema` → visitor hash → `RPUSH` → 204. 8192-byte body cap. `receivedAt` stamped here, never the worker. IP read from `x-forwarded-for`, fed to the hash, then discarded — never in the payload, a log, or a response. Every path is caught and returns 204 with an empty body; nothing throws into the response. |
| `apps/web/public/s.js` | Unchanged this slice. It reads `data-site-id` off its own tag and POSTs one pageview with `keepalive: true`, swallowing every error so nothing reaches a customer's console. It was already correct — it was POSTing into a 404, and now POSTs into a live route. |

Supporting files, not part of the reviewable surface: `apps/web/.env.example` (key names only,
no values), `apps/web/.gitignore` (adds `!.env.example` so the key-name template is committed
while `.env*` stays ignored), `apps/web/package.json` and `bun.lock` (adds `ioredis`, `zod`,
the `@enumerator/shared` workspace dependency), and `CLAUDE.md`'s regenerated `workspaces`
block.

### How it fits together

`env.ts` parses env once and exposes `getDailySalt()`. `redis.ts` builds one client from that
env and exports the queue key. `visitor-hash.ts` turns four inputs into a digest. `event.ts`
defines the two shapes. `route.ts` is what now wires all four together on a real POST.

---

## QA

**What does a user get that they didn't before?**
Nothing visible — no dashboard, no login; that is slices 3 onward and build steps 3–6. What
changed is invisible but real: loading a page with the script tag produces an entry in a Redis
list, waiting for a worker (slice 3) to drain it into Postgres. Before this slice, the same
page load got a 404 and nothing was recorded anywhere.

**What happens when it fails?**
Malformed JSON, a body missing `path`, a body over 8192 bytes, an unknown site ID, Redis
unreachable — every one returns 204 with an empty body, identical to success. The route never
returns a different status or a body for any outcome (ADR-004): a browser can do nothing with
an error, and telling an abuser which forgeries worked is free intelligence. Redis errors are
caught in the route and logged by message only, never the payload, which could carry the IP.

**Does this touch existing behaviour?**
No. `apps/web` had no routes before this slice. Everything here is new files plus dependency
additions.

**Any data migration?**
None. No `packages/db`, no Prisma schema, no table — that is slice 3. The only place data
lands is a Redis list.

**Any auth implication?**
The route is deliberately public and unauthenticated (ADR-005). That is not new, but it is
live for the first time. See the deployment risk below.

**What did we deliberately not do?**
Origin checking, site-ID lookup, and rate limiting — all slice 2 (tasks 7–11). Right now any
`siteId` string that passes schema validation, from any origin, gets enqueued.

---

## Verify it yourself

```bash
cd apps/web && bun test          # expect 42 pass, 0 fail
cd apps/web && bun x tsc --noEmit
cd packages/shared && bun test   # expect 29 pass, 0 fail
```

Root-level `bun run test` does **not** work — see Deferred work item 3 for why, and the
one-line fix that was deliberately not applied.

End to end: run `bun run dev` in `apps/web`, load a page carrying
`<script src="/s.js" data-site-id="..." defer></script>`, and watch the network tab. Expect
`POST /api/e` → 204, empty body. Then `LLEN enumerator:ingest:queue` against the configured
`REDIS_URL` — it goes up by one. Inspect the entry: it carries a `visitorHash`, a `receivedAt`
close to now, and no IP.

---

## How the route got built — read this before trusting the green suite

Task 5 ran three cycles, one attempt each. **Only T-05 and T-08 were genuine red tests**; they
failed for the right reason before the code existed. T-04, T-06, T-07 and T-09 passed the
moment they were written, because cycle 1 built the entire valid path in one pass and Zod
strips unknown keys by default.

They were kept as regression tests, not dressed up as red. Each was checked for vacuousness,
and the two highest-consequence ones were confirmed by deliberately breaking the
implementation and watching the test catch it:

- Hard-coding `receivedAt` to a fixed date → **T-06 failed**, as it must.
- Replacing the visitor hash with the padded IP → **T-04 failed**, as it must.

Both mutations were reverted, and `git diff` confirmed `route.ts` back at its committed state
each time. The lesson carried into `implementation.md` for slice 2: building a whole happy
path in one cycle costs you the red step on everything that falls out of it.

**Also worth knowing:** the coder agent twice committed source without its matching test file,
leaving `route.test.ts` untracked. Both were caught and corrected before anything was pushed.
Worth a `git show --stat` on any coder commit if you are auditing this yourself.

---

## The deployment risk

**Slice 1 ships a public, unauthenticated endpoint with no rate limit, no origin check, and no
site-ID validation.** Anyone who finds `/api/e` can push arbitrary well-formed events onto the
buffer: inflate counts, waste Redis memory, or — once slice 3 lands — fill `raw_events` with
garbage.

`design.md`'s risk table already names this and states the mitigation is a **human decision**,
not a code fix: land slices 1 and 2 together before any deploy, or reorder so slice 2 goes
first.

**Do not deploy this anywhere reachable until slice 2 lands.** Merging to `main` is fine —
`main` is not a deploy target — but do not point an internet-facing host at it.

---

## Deferred work

1. **The client IP source is an assumption, not a spec decision.** `design.md` never says where
   the IP comes from; this slice reads the first hop of `x-forwarded-for`. That header is
   client-supplied and trivially spoofable unless something in front of the app overwrites it,
   and nothing does yet — `hosting / deploy target` is still `undecided` in `tech-stack.yaml`.
   A spoofed IP changes the visitor hash, so an attacker could inflate unique-visitor counts.
   The usual fix is a host-provided header (`x-vercel-forwarded-for`, `CF-Connecting-IP`), which
   only becomes available once a host is chosen. Flagged here so it is not forgotten then.
2. **The 8192-byte body cap is an implementation choice, not a spec number.** `design.md` says
   there is a cap; it does not say what. 8192 was picked to sit comfortably above the ~4.3 KB
   body T-09 requires to still be enqueued.
3. **`bun run test` at the repo root is broken, and was deliberately left broken.** Bun only
   loads `.env` from the current working directory, so the root suite cannot see
   `apps/web/.env`, and `route.test.ts` imports `env.ts`, which parses env at import time — the
   whole process throws at import, not just one test. Verified fix: root `package.json` →
   `"test": "bun test --env-file=apps/web/.env"`, which gives 42 pass; Bun silently ignores a
   missing env-file, so a fresh clone still runs. Root `package.json` is **outside slice 1's
   blast radius**, so it was not touched. This needs a decision at the gate, not a quiet fix.
   Until then, run per workspace.

---

## Documentation updated

- [x] `specs/004-buffered-ingest/implementation.md` — task 5 `done` with commit hashes, slice 1
      marked awaiting review, session notes appended. Shipped in the same commit as the code.
- [x] `CLAUDE.md` — `workspaces` block regenerated by `bun run docs:sync`, not hand-edited.
- [ ] `specs/004-buffered-ingest/design.md` — not touched. Nothing in it went stale as a result
      of task 5.

The `check-test-count.sh` baseline is still **32**, recorded at the start of this slice and
stored untracked in `.claude/.test-count-baseline`. It is deliberately not re-recorded here:
the guard's job is to prove the count never dropped during the slice, which it did not
(32 → 38). Re-baseline at the start of slice 2, not at the end of slice 1.
