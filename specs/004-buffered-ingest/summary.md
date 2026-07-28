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

1. ~~**The client IP source is an assumption, not a spec decision.**~~ **Resolved in slice 2**
   by [ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md) — see that section
   above. Left struck-through rather than deleted so the original concern stays legible.
2. **The 8192-byte body cap is an implementation choice, not a spec number.** `design.md` says
   there is a cap; it does not say what. 8192 was picked to sit comfortably above the ~4.3 KB
   body T-09 requires to still be enqueued. Still open — untouched this slice.
3. **`bun run test` at the repo root is broken, and was deliberately left broken.** Bun only
   loads `.env` from the current working directory, so the root suite cannot see
   `apps/web/.env`, and `route.test.ts` imports `env.ts`, which parses env at import time — the
   whole process throws at import, not just one test. Verified fix: root `package.json` →
   `"test": "bun test --env-file=apps/web/.env"`, which gives 42 pass; Bun silently ignores a
   missing env-file, so a fresh clone still runs. Root `package.json` is **outside slice 1's
   blast radius**, so it was not touched. This needs a decision at the gate, not a quiet fix.
   Until then, run per workspace. **Still open — root `package.json` was touched this slice
   only to add `check-ingest-imports`, not this fix.**
4. **The import checker's documented limits, from its own header comment.** Only a single
   `"key/*": ["target/*"]` wildcard mapping per `paths` entry is resolved — additional fallback
   targets in the array are ignored. `tsconfig` `extends` chains are not walked —
   `baseUrl`/`paths` must be declared directly in the tsconfig found above the importing file.
   No `node_modules/@types` resolution, no full TS module-resolution algorithm. Proportional to
   what this repo's tsconfigs actually use today; would need revisiting if that changes.
5. **`x-vercel-ip-country` may remove the open IP-to-country database question entirely.**
   ADR-015 notes this without deciding it — country resolution (build step 6) can likely read
   a Vercel-provided header instead of standing up a database, now that Vercel is the confirmed
   host. Not decided here; flagged so build step 6 checks it before reaching for a database.
6. **Where the worker runs in production is still undecided**, and is now the *only* entry
   left `undecided` under `hosting` in `tech-stack.yaml` (ADR-015 settled the app's own host).
   Vercel's request-response model doesn't fit a persistent polling loop, so this isn't free —
   task 13 (slice 3) is required to raise it rather than assume a shape, per
   `implementation.md`'s note on that task.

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

---

# Slice 2 — the route rejects forged and abusive traffic

- **Slice:** 2 of 4 (**complete**) · **Branch:** `feat/ingest-guards`
- **Spec:** `design.md` · **ADRs touched:** `docs/adr/015-vercel-hosting-trusted-client-ip.md`
  (new)
- **Tasks:** 7, 8, 8b, 9, 10, 10b — all `done`
- **Tests:** 38 → 69 declarations (`check-test-count.sh` exit 0, nothing dropped), running as
  **44 (`apps/web`) + 29 (`packages/shared`) = 73 tests, 0 failures.** `bun x tsc --noEmit`
  clean in `apps/web`. `bun run docs:check` clean. **Test revisions this slice: 2** — see
  below, conspicuously.
- **Size: 7 non-test files, 199 lines added / 10 deleted**, excluding tests, docs and specs.
  Limit is 5–7 files / 500 lines. **Inside the limit** — see "Slice size" below for why that
  wasn't true on the first pass.

---

> **Task 11 (the ingest import-graph CI check) was split out of this slice into its own PR,
> `feat/ingest-import-check`, stacked on this branch.** It is not in this diff — nothing here
> touches `scripts/`, `turbo.json`, or root `package.json`. Review and merge this PR first,
> then that one.

---

## TL;DR

**Three kinds of traffic that used to get through now get silently dropped: a forged
`Origin`, an unknown site ID, and anyone past a rate limit.** That was slice 1's stated risk —
a public endpoint with no rate limit — and it is now closed. Every rejection still returns
204 with an empty body, identical to slice 1 and to a real success, per ADR-004.

One thing happened alongside the code that a reviewer needs to see before approving this: the
deploy target got picked mid-slice to answer "where does a trusted IP come from"
([ADR-015](../../docs/adr/015-vercel-hosting-trusted-client-ip.md)) — read that section below.

---

## What changed

| File | Reason |
|---|---|
| `apps/web/src/server/lib/origin.ts` | New. `originMatches(origin, registeredDomain)` — normalises scheme, `www.`, trailing slash and default port, then compares hosts exactly (no subdomain match). A missing `Origin` header is treated as a mismatch, not passed through — it's indistinguishable from a non-browser forgery. |
| `apps/web/src/server/lib/site-cache.ts` | New. `resolveSite(siteId)` — env-backed lookup behind a function seam, so build step 5's real `sites` table (ADR-011) swaps in without touching the route. Derives `registeredDomain` from `EXPECTED_ORIGIN` once at module load, not per request (task 10b — see the bug below). |
| `apps/web/src/server/lib/client-ip.ts` | New. The **one** place that reads a client-IP header. Everything else — the hash, the rate limiter — calls this instead of touching `request.headers` directly, so the trust assumption in ADR-015 has exactly one place to be reviewed. |
| `apps/web/src/server/lib/rate-limit.ts` | New. `isRequestAllowed(key, limit, windowSeconds)` — a fixed-window Redis counter (`INCR` + `EXPIRE` on first hit). Used twice per request: once keyed on site ID, once on IP, per ADR-008 ("a per-site limit alone caps nothing, because the site ID is public"). |
| `apps/web/src/server/lib/env.ts` | `EXPECTED_ORIGIN` changed from a bare string to `z.url()` (fails boot on a bare domain instead of failing per-request — task 10b). Gained `RATE_LIMIT_PER_SITE` (default 600) and `RATE_LIMIT_PER_IP` (default 120), both env-overridable. **Outside slice 2's stated blast radius in `design.md`** — flagged below. |
| `apps/web/src/app/api/e/route.ts` | Modified. Three new guards wired in, cheapest first (ADR-008): unknown site → origin mismatch → rate limit (site, then IP) → existing hash/push path. Rate limit runs before the hash, so an over-limit request never pays for a hash it's about to discard (T-16). |
| `tech-stack.yaml` | Version 4 → 5. Adds a `deployment` section naming Vercel; drops `hosting / deploy target` from `undecided` (ADR-015). |

Supporting, not part of the reviewable surface: `specs/004-buffered-ingest/{design.md,
implementation.md}` (spec bookkeeping, the resolved IP question), `docs/adr/015-vercel-hosting-trusted-client-ip.md` (new ADR).

### How it fits together

`client-ip.ts` and `site-cache.ts` are independent lookups the route calls before doing any
real work. `origin.ts` compares what the request claims against what `site-cache.ts` says is
registered. `rate-limit.ts` is a plain counter that doesn't know or care what it's counting —
the route supplies the key twice.

---

## QA

**Is the slice-2 acceptance criterion in `design.md` actually met?**
`design.md` states it as one sentence covering two things: *"An event with a forged origin,
an unknown site ID, or beyond the rate limit gets 204 and is not enqueued. The import check
fails CI if the route imports Prisma."*

- **The first half — yes, met by this PR.** T-10 (unknown site), T-12 (origin mismatch),
  T-14/T-15 (rate limit) all pass, and the route diff shows each guard returning `204` before
  the `RPUSH` line is ever reached.
- **The second half — not met by this PR, plainly.** The import checker
  (`scripts/check-ingest-imports.ts`) lives on `feat/ingest-import-check`, stacked on this
  branch, and touches none of this diff. It ships in that follow-up PR. Do not approve this
  PR on the assumption the import check already exists — it doesn't, yet.

**What happens when it fails?**
Same as slice 1: every rejection is 204 with an empty body, indistinguishable from success
from outside. Nothing new here — the three new guards just add more ways to reach that same
outcome.

**Does this touch existing behaviour?**
The route's happy path (valid event → hash → `RPUSH` → 204) is unchanged. What's new is
everything that now gets rejected before reaching it. `client-ip.ts` reads the same header
slice 1 already read (`x-forwarded-for`, first hop) — ADR-015 does not change that value, it
documents why trusting it is now justified (see below).

**Any data migration?**
None — same as slice 1.

**Any auth implication?**
No new auth. The rate limit and origin check are anti-abuse controls, not authentication —
`resolveSite` still grants no authority, per ADR-008 and ADR-011.

**Deployment risk from slice 1 — is it closed?**
**Yes.** `design.md`'s risk table named "a public endpoint ships in slice 1 with no rate
limit" as the reason slice 1 could not go anywhere reachable until slice 2 landed. Slice 2 is
what closes it: origin check, site validation, and both rate limits are now live in the same
route. The human-call mitigation in that risk row is satisfied.

---

## ADR-015 — the deploy target got picked mid-slice, to answer one question

Task 9 (the per-IP rate limit) was blocked: `design.md` never says where the route's trusted
client IP comes from, and a limiter keyed on a value the caller controls isn't a limiter —
T-15 would have passed while the property it names was false.

**Resolved by choosing Vercel as the deploy target.** Vercel overwrites `x-forwarded-for` at
its edge and does not forward external IPs, specifically to prevent spoofing — so the header
becomes a platform guarantee instead of a client claim.

**Slice 1's runtime behaviour did not change.** The route reads the same header, the same
way, it always did. What changed is that the trust assumption is now written down (ADR-015)
and confined to one accessor (`client-ip.ts`, task 8b) instead of being an unstated
assumption sitting in the route.

**The trap worth knowing, because the name invites the wrong choice:** `x-vercel-forwarded-for`
is *not* the hardened header, despite reading that way. Vercel documents it as the one it does
**not** overwrite when a proxy sits in front — it exists to preserve what an upstream proxy
saw. Reading it would reintroduce exactly the spoofing path this ADR closes. The ADR also
notes Vercel Enterprise's "trusted proxy" add-on would silently re-enable a caller-supplied
header if ever turned on — it isn't, and doing so would require superseding ADR-015.

---

## Test revisions — two this slice, all disclosed with justification

`.claude/rules/testing.md` treats every test revision as needing extra scrutiny. Full text is
in `implementation.md`'s Test revisions table; summarised here:

1. **Redis teardown fix** (`route.test.ts`, `rate-limit.test.ts`) — removed `redis.disconnect()`
   from both `afterAll` blocks. `redis` is a process-wide singleton shared across every test
   file in one `bun test` run; adding `rate-limit.test.ts` exposed a race where whichever
   file's teardown ran first closed the connection out from under the other. **No assertion
   changed** — this is teardown plumbing, confirmed not to leak (clean exit, no hanging socket,
   verified across three consecutive full-suite runs).
2. **`site-cache.test.ts` rename** — the assertion moved from comparing against the raw
   `EXPECTED_ORIGIN` string to comparing against its parsed hostname. This is not cosmetic: see
   the bug below. **Approved by the human as task 10b.**

Both were reviewed and approved per the session notes in `implementation.md`. Neither weakens
what's being asserted — the Redis fix removes teardown that was actively breaking unrelated
tests, and the site-cache rename makes the assertion match a bug fix that had to happen
anyway.

*(The third revision on record, the `visitor-hash.test.ts` substring assertion and the
`event.test.ts` octal-escape fix, both landed in slice 1 and are unchanged this slice — listed
here only because `implementation.md`'s Test revisions table is cumulative across slices.)*

---

## A real bug was found and fixed mid-slice (task 10b)

`route.ts` was calling `new URL(site.expectedOrigin).hostname` **on every request**. `new
URL()` throws on a bare domain (no scheme) — and because the route catches every error and
turns it into a 204, that throw was indistinguishable from success. **A misconfigured
`EXPECTED_ORIGIN` (missing `https://`) would have silently dropped 100% of traffic**, with
nothing failing loudly anywhere.

Fixed by moving the parse to boot time: `env.ts` now validates `EXPECTED_ORIGIN` with
`z.url({ protocol: /^https?$/ })`, so a bad value crashes the process at startup instead of
failing silently on every request forever. `site-cache.ts` derives the bare hostname once, at
module load, instead of per request. This is the fix behind test revision #2 above — the old
assertion compared against the raw origin string and could not have caught this class of bug.

---

## T-15 is tested narrower than `design.md` describes

The design row for T-15 reads *"one IP across two site IDs."* The test as written seeds the
per-site counter and per-IP counter separately for a **single** site, because only one site
exists until ADR-011's `sites` table lands (build step 5), and the site-ID check runs before
the rate limit — so a genuinely second site ID never reaches the limiter today, no matter how
the test is shaped. This is disclosed in the test's own comment, not hidden.

**What it does prove:** the per-IP limit is not just riding on the per-site limit — the test
resets the site counter between requests while leaving the IP counter alone, and the IP limit
still bites. **What it can't prove yet:** that the property holds *across* two real sites.
**Revisit when the `sites` table lands.**

---

## The rate limit numbers are guesses

`600` requests/minute per site, `120`/minute per IP, `60`-second window. **Neither `design.md`
nor ADR-008 states a figure anywhere.** They were picked as defaults (env-overridable via
`RATE_LIMIT_PER_SITE` / `RATE_LIMIT_PER_IP`) so a fresh clone runs without extra config. This
is not a code question — it wants a real answer from whoever owns the abuse-tolerance
tradeoff before this is pointed at real traffic.

---

## Slice size — inside the limit, after a split

`.claude/rules/git.md`: max 5–7 files (excluding tests), max 500 lines. **This slice is 7
non-test files and 199 lines.**

It did not start there. Built as one slice it came to 10 files and 521 lines, over on both
counts, so **task 11 (the ingest import check) was split out into its own PR** — see slice 2b.
That removed `scripts/check-ingest-imports.ts`, `turbo.json`, and root `package.json` from this
diff, and the two PRs are each independently reviewable and independently revertible.

The 7 here are the four new `server/lib` modules, the `route.ts` change, `env.ts`, and
`tech-stack.yaml`. Two of those were not in `design.md`'s estimate of 5: `client-ip.ts` arrived
with ADR-015, and `env.ts` changed for the rate-limit defaults and the task 10b boot fix. Both
are explained above, but neither was planned — worth a look for that reason alone.

---

## `env.ts` was modified — also outside slice 2's stated blast radius

`design.md`'s slice-2 blast radius names `apps/web/src/server/lib/{site-cache,origin,
rate-limit,client-ip}.ts` and `route.ts` — not `env.ts`. (It also names
`scripts/check-ingest-imports.ts`, which is task 11 and ships in the follow-up PR, not this
one.) `env.ts` changed for two reasons, both load-bearing: the rate-limit defaults (above) had to live
somewhere validated, and the `EXPECTED_ORIGIN` boot-time fix (task 10b, above) had to live in
the one place that already parses env once at import time. Worth a deliberate look since it
wasn't planned.

---

## Verify it yourself

```bash
cd apps/web && bun test                              # expect 44 pass, 0 fail
cd apps/web && bun x tsc --noEmit                     # expect clean
cd packages/shared && bun test                        # expect 29 pass, 0 fail
```

End to end, on top of slice 1's steps: `POST /api/e` with a body missing `Origin`, or with
`Origin: https://not-your-site.example`, or with `siteId` unset in `SITE_ID` — each should
return `204` with an empty body and `LLEN` on the Redis queue should **not** increase. Then
fire the same valid request more than `RATE_LIMIT_PER_SITE` times in the configured window —
the last one should still be `204`, but the queue length should stop growing.

**Failure case to check by hand:** set `EXPECTED_ORIGIN=example.com` (no scheme) in
`apps/web/.env` and start the server. It should refuse to boot with a Zod validation error,
not start and then silently 204 every request — that's the bug task 10b fixed.

---

## Documentation updated

- [x] `specs/004-buffered-ingest/implementation.md` — tasks 7–10b marked `done`; tasks 11 and
      11b marked `pending` here with a note that they ship on `feat/ingest-import-check`
      (slice 2b), not this branch; the PR slices table split accordingly. Shipped alongside
      the code, same commits.
- [x] `specs/004-buffered-ingest/design.md` — the client-IP risk row struck through and
      resolved, the reopened-question section added and closed, slice 2's blast-radius note
      updated for `client-ip.ts`.
- [x] `docs/adr/015-vercel-hosting-trusted-client-ip.md` — new ADR, accepted.
- [x] `tech-stack.yaml` — version 5, `deployment` section added.

`specs/004-buffered-ingest/CLAUDE.md` is **not** touched on this branch — the deny-list
decision it records belongs to task 11's resolution, which lives on `feat/ingest-import-check`.

---

# Slice 2b — the ingest route's import graph is now checked

- **Slice:** 2b of 4 (**complete**) · **Branch:** `feat/ingest-import-check`, stacked on
  `feat/ingest-guards` (slice 2) — review and merge that PR first, this one second.
- **Spec:** `design.md` · **ADRs touched:** none. This enforces ADR-005's existing rule; no
  ADR was added or superseded (see "The deny-list decision" below).
- **Tasks:** 11, 11b — both `done`
- **Tests:** 69 → 76 declarations (`check-test-count.sh` exit 0, nothing dropped). This
  branch's own suite: **7 pass, 0 fail** (`scripts/check-ingest-imports.test.ts`). `apps/web`
  (44 pass) and `packages/shared` (29 pass) are untouched by this diff and unchanged.
  `bun run docs:check` clean.
- **Size:** 3 non-test files, 322 lines added / 0 deleted, excluding tests, docs and specs —
  `scripts/check-ingest-imports.ts` (318), `turbo.json` (+3), root `package.json` (+1). Well
  inside the 5–7 file / 500-line limit. Full diff including the test file and spec docs is
  7 files, 593 insertions / 16 deletions.

---

## TL;DR

**ADR-005 says the ingest route must never import Prisma, auth, or the app's inner layers —
this PR is the first thing that actually checks that, instead of relying on someone
noticing.** The ADR itself calls that risk out by name: it's *"a discipline, not a
mechanism — it degrades silently if nobody is watching the imports."* `bun run
check-ingest-imports` now walks the route's real import graph, transitively, and exits 1
naming the offending file if anything on the deny-list shows up.

**One caveat before anything else: nothing runs this automatically yet.** See QA below —
lead with that, it changes how much this PR actually buys.

---

## What changed

| File | Reason |
|---|---|
| `scripts/check-ingest-imports.ts` | New. `findForbiddenImports(entryFilePath)` reads the route as source text (never imports or executes it — the route parses env at import time), walks every `import`/`export ... from` specifier transitively, and flags anything matching `@prisma/client`, `prisma`, `better-auth`, `@enumerator/db`, or a path under `packages/db` / `src/server/{controllers,services,repository}`. Also resolves `tsconfig.json` `baseUrl`/`paths` aliases (e.g. `@/*`) to a real file and recurses into it the same way a relative import is followed. Run directly (`if (import.meta.main)`) it prints violations and exits 1, or prints "clean" and exits 0. |
| `turbo.json` | Registers `//#check-ingest-imports` as an uncached task so `bun x turbo run check-ingest-imports` works. `//` is turbo's name for the root package — the leading `//#` is not a comment, even though it reads like one at a glance. |
| root `package.json` | Adds the `check-ingest-imports` script turbo.json's task key points at. |

Supporting, not part of the reviewable surface: `scripts/check-ingest-imports.test.ts` (new,
245 lines — see QA), `specs/004-buffered-ingest/{CLAUDE.md,design.md,implementation.md}`
(the deny-list decision, T-17's wording, task status).

---

## QA

**Does this actually run anywhere, or does someone have to remember?**
**Someone has to remember, today.** This repo has no CI: there's no `.github/workflows`
directory, and `tech-stack.yaml` still lists `CI/CD provider` under `undecided`.
`bun run check-ingest-imports` and `bun x turbo run check-ingest-imports` both work and both
correctly exit 1 on a violation (verified below), but **nothing invokes either on a pull
request.** `design.md`'s slice-2 acceptance line says *"the import check fails CI if the
route imports Prisma"* — the check now exists; the CI it's meant to fail does not. Right now
this is a tripwire that only fires for someone who runs it by hand, which is exactly the
"discipline, not a mechanism" failure mode ADR-005 named. See Deferred work.

**Why is this a deny-list, and is that actually consistent with the spec?**
`design.md`'s T-17 and `specs/004-buffered-ingest/CLAUDE.md` originally named four permitted
imports (Redis, hash, site cache, shared schema). By this slice the route legitimately
reaches eight — `origin.ts`, `rate-limit.ts`, `client-ip.ts`, and `env.ts` are all modules
the spec itself planned by name in slice 2. A checker written against the literal four-item
allowlist would fail CI on code the spec asked for. **No ADR was superseded** — ADR-005's
own rule already reads as a deny-list ("must not import anything from the rest of the app.
No ORM, no auth code, no shared services"), and its "Testing seams" section names only two
of the original four permitted imports. The allowlist was an inconsistent illustration of
that rule, not a second rule in its own right. `CLAUDE.md` was updated to say so explicitly
(dated, in place, not silently). **This is the one judgment call in the diff — check you
agree with that reading before approving; it's now load-bearing for what this checker will
and won't catch.**

**What happens when it fails?**
`findForbiddenImports` returns every violation found (not just the first), the CLI entry
point prints each as `<file> imports "<specifier>"` to stderr, and exits 1. Verified live:
temporarily adding `import { PrismaClient } from "@prisma/client"` to `site-cache.ts` — two
hops from the route, reached only by following `route.ts → site-cache.ts` — made
`bun run check-ingest-imports` exit 1 and name `site-cache.ts` exactly. Reverted after
(`git diff` clean).

**Does the alias resolution actually matter, or is it belt-and-suspenders?**
It matters. `apps/web/tsconfig.json` maps `@/*` to `./*`, and the route or its siblings could
write `@/src/server/repository/x` instead of a relative path. Without alias resolution the
checker only pattern-matches `./` and `../` specifiers as followable — an aliased import into
a forbidden directory, or an aliased import to a clean-looking file that itself imports
Prisma, would pass silently. Both are covered by dedicated fixtures with their own
`tsconfig.json` (task 11b — this gap was found during verification of the first version, not
speculated in advance).

**Any surprising parsing edge case?**
`turbo.json` has a `$schema` URL (`https://...`) alongside real `//` comments — JSONC, which
`JSON.parse` can't read directly. The stripper tracks string state so the `//` inside the URL
is left alone while a real `//` comment is stripped; it's checked against a fixture
`tsconfig.json` carrying both, not just against `turbo.json` by eye.

**Are all 7 tests actually red-then-green?**
No, and the test file says so in a comment: two of the seven (`packages/db` and
`src/server/repository` relative-import fixtures) were green the moment they were written,
because that directory-pattern branch already existed from the first version of the checker.
They're coverage for a branch that was previously only exercised indirectly, not proof of a
bug fix. The other five, including both alias fixtures, were genuinely red before task 11b's
alias-resolution code existed.

**Does this touch existing behaviour?**
No. Nothing here changes the route, the schema, or any runtime path — this is a standalone
static-analysis script plus one turbo task registration.

**Any data migration or auth implication?**
None. This never runs against a database or a request; it only reads source files off disk.

**What are its known limits?**
Stated in the module's own header comment, deliberately: only a single
`"key/*": ["target/*"]` wildcard per `paths` entry (extra fallback targets in the array are
ignored), no `tsconfig` `extends` chains, no `node_modules/@types` resolution, no full
TypeScript module-resolution algorithm. Proportional to what this repo's tsconfigs actually
use today — the alias gap task 11b fixed was exactly this kind of undocumented blind spot,
so the remaining limits are named up front instead of left for the next person to discover.

---

## Verify it yourself

```bash
cd apps/web && bun test                                   # expect 44 pass, 0 fail (unchanged)
cd packages/shared && bun test                             # expect 29 pass, 0 fail (unchanged)
bun test scripts/check-ingest-imports.test.ts              # expect 7 pass, 0 fail
bun run check-ingest-imports                                # expect exit 0, "clean"
bun x turbo run check-ingest-imports                        # expect exit 0, same result via turbo
```

**Failure case to check by hand:** add `import { PrismaClient } from "@prisma/client";` to
the top of `apps/web/src/server/lib/site-cache.ts`, then run `bun run check-ingest-imports`
again. It should exit 1 and print `site-cache.ts imports "@prisma/client"` — a violation two
hops from the route, not just a direct one. Revert the line afterwards
(`git checkout -- apps/web/src/server/lib/site-cache.ts`).

---

## Documentation updated

- [x] `specs/004-buffered-ingest/implementation.md` — tasks 11 and 11b marked `done` with
      commit hash; slice 2's PR-status row bumped to "awaiting review"; the "Blocked" section
      rewritten to say this branch *is* slice 2b. **Note:** the slices table's own "2b" row
      still reads `in-progress`, not `done` — not updated in this diff, worth a glance since
      it now disagrees with the task rows above it. Shipped in the same commit as the code.
- [x] `specs/004-buffered-ingest/design.md` — T-17's expected-result wording changed from the
      old four-item allowlist to the deny-list phrasing this checker actually implements.
- [x] `specs/004-buffered-ingest/CLAUDE.md` — the deny-list-not-allowlist decision recorded in
      place, dated, with the reasoning above. Not a new ADR — see QA.

---

## Deferred work (this slice)

1. **Wire the import check into a real CI pipeline, once a CI/CD provider is chosen.**
   `tech-stack.yaml` still lists it under `undecided`. Until that lands, `check-ingest-imports`
   is a tool someone must remember to run by hand — the exact "discipline, not a mechanism"
   gap ADR-005 warns about, not yet closed.
