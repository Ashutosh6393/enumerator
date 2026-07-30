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

---

# Slice 3 — events reach Postgres

- **Slice:** 3 of 4 (**complete**) · **Branch:** `feat/worker-drain`
- **Spec:** `design.md` · **ADRs touched:** none new — this slice builds what ADR-004 and
  ADR-010 already specified (the composite key, the processing-list handoff).
- **Tasks:** 12, 13, 14, 15 — all `done`
- **Tests:** 76 → 84 declarations across the slice (`check-test-count.sh` exit 0, nothing
  dropped). By suite: `apps/worker` **6 pass, 0 fail** (`raw-events.repository.test.ts` ×2,
  `drain.test.ts` ×4), `packages/db` **2 pass** (`raw-event.test.ts`), `apps/web` (44) and
  `packages/shared` (29) unaffected. `bun x turbo run typecheck` clean, 4/4 workspaces.
  `check-ingest-imports` clean. **Test revisions this slice: 2, both in one file — see
  below, conspicuously.**
- **Size:** 6 hand-written source files, **~249 lines**, excluding tests, docs, specs, the
  lockfile and generated/pure-config files — inside the 5–7 file / 500-line limit in
  `.claude/rules/git.md` with room to spare. The full diff, counting `bun.lock`, the
  generated migration SQL, every `package.json`/`tsconfig.json`, and `implementation.md`, but
  excluding only the 3 test files, is **21 files / ~1007 lines** — not what the limit is
  measured against, but worth seeing before approving. Raw `git diff main...HEAD --stat`:
  24 files, 1436 insertions, 31 deletions.

---

## TL;DR

**A pageview no longer just sits on a Redis list — a worker now drains it into a real
`raw_events` row in Postgres, in batches of up to 100, without duplicating a row on replay.**
That is slice 3's stated acceptance test in `design.md`, and it now passes: the composite
primary key `(event_id, received_at)` is live, `apps/worker` is a real long-lived process, and
`drain()` moves entries through Redis's processing list before they land in the database.

Two things a reviewer needs before approving this, both explained in full below: **every test
in this slice passed the moment it was written**, so the evidence for each one is a reverted
mutation, not a red-then-green cycle — read "How this was proved" before trusting the green
suite. And **the queue key moved out of `apps/web` and into `packages/shared`**, which
touches a file under `apps/web` even though this slice's stated blast radius says it
shouldn't — that was raised and approved mid-slice, not slipped in.

---

## What changed

| File | Reason |
|---|---|
| `packages/db/prisma/schema.prisma` + `prisma/migrations/20260729091742_create_raw_events/` | New. The `RawEvent` model and the first migration. `@@id([eventId, receivedAt])` is the composite key ADR-010 requires — the migration's raw SQL confirms `PRIMARY KEY ("event_id","received_at")`, not `event_id` alone. |
| `packages/db/prisma.config.ts` | New. Prisma 7 moved connection config out of `schema.prisma` entirely. Migrations run against the **direct** (unpooled) Neon string; `PRISMA_TARGET=test` switches the CLI to a separate Neon test branch so drain tests can truncate `raw_events` without touching dev data. |
| `packages/db/src/client.ts` | New. `createPrismaClient(connectionString)` — the package's one public entry. Prisma 7 requires a driver adapter (`PrismaPg`); a bare `new PrismaClient()` will not connect. Deliberately **no module-load-time singleton** — slice 1's shared-Redis-client teardown race (see Test revisions) is exactly the failure mode a singleton here would reintroduce. |
| `apps/worker/package.json`, `tsconfig.json`, `.env.example` | New. The workspace scaffold — `dev` runs `bun run --watch src/index.ts` under `turbo run dev`; `.env.example` names `DATABASE_URL`, `REDIS_URL`, `TEST_DATABASE_URL` with no values. |
| `apps/worker/src/env.ts` | New. Zod-parses `DATABASE_URL` and `REDIS_URL` at import time, mirroring `apps/web`'s pattern — a missing value kills the process at boot, not mid-drain-cycle. |
| `apps/worker/src/index.ts` | New. The long-lived entry point: imports `./env` for its boot-time side effect, registers `SIGINT`/`SIGTERM` handlers, and `await`s a promise only the shutdown handler resolves — plain `process.on()` registration does not keep Bun's event loop open by itself (found by testing, see session notes). No drain loop body yet; that is task 15/`drain.ts`. |
| `apps/worker/src/raw-events.repository.ts` | New. `insertRawEvents(prisma, events)` — raw SQL (the one file this repo permits it in, per `tech-stack.yaml`'s `raw_sql_exception`), because Prisma's `createMany` cannot express `ON CONFLICT (event_id, received_at) DO NOTHING` against a composite key. Every value is bound as a numbered parameter built from row/column position; nothing from the event batch is ever concatenated into the query string. |
| `apps/worker/src/drain.ts` | New. `drain(redis, prisma, queueKey)` — one cycle: `LMOVE` up to 100 entries onto a companion processing list, re-validate each with `BufferedEventSchema` (the payload crossed a process boundary, so it's an external input again), insert via the repository, then `LREM` only what was inserted. Insert-before-`LREM` is deliberate: it is what makes a mid-cycle death recoverable rather than a silent drop. |
| `packages/shared/src/queue.ts` (+ re-export from `apps/web/src/server/lib/redis.ts`) | New / modified. `INGEST_QUEUE_KEY` moved here so `apps/web`'s `RPUSH` and `apps/worker`'s `LMOVE` read the same name from one place instead of two constants that could drift silently. `apps/web`'s import path is unchanged — `redis.ts` now re-exports rather than defines. **This is the one file that widens slice 3's stated blast radius into `apps/web`** — see below. |

Supporting, not part of the reviewable surface: `bun.lock` (workspace + dependency entries
added by `bun install`), `CLAUDE.md` (`workspaces` block regenerated by `bun run docs:sync`),
`packages/db/.gitignore` (ignores the generated Prisma client directory),
`specs/004-buffered-ingest/implementation.md` (task states, session notes, the Test revisions
table).

### How it fits together

`schema.prisma` and the migration define the table; `client.ts` is how any app gets a
connected Prisma instance without a shared singleton. `env.ts` and `index.ts` make
`apps/worker` a process that boots safely and stays alive. `raw-events.repository.ts` is the
only place SQL is written by hand. `drain.ts` is what calls the repository, and `queue.ts` is
the name both `apps/web` and `apps/worker` now agree on without importing each other.

---

## QA

**What does anyone get that they didn't before?**
Still nothing visible — no dashboard, no login. What changed is that the pipe now has both
ends: a pageview that reaches Redis (slices 1–2b) now actually reaches `raw_events` in
Postgres, with the worker running as a real long-lived process rather than existing only on
paper.

**What happens when it fails?**
- **A malformed queue entry** (not JSON, or JSON that fails `BufferedEventSchema`) is dropped
  and the cycle continues — it does not throw, and it does not stay stuck on the processing
  list forever. This is disclosed as a real bug found during this slice; see below.
- **A crash mid-cycle** (after `LMOVE`, before `LREM`) leaves entries on the processing list,
  recoverable — but nothing yet reads that list back on restart. That is task 16, slice 4, not
  built here.
- **Postgres unreachable** — `drain()` does not catch this today. The insert throws, the
  cycle fails, and there is no retry or backoff. That is task 17, slice 4, deliberately not
  started (see "Still open" below — it is blocked on a real decision).
- **Redis unreachable** — same: not handled here, unchanged from slices 1–2b's behaviour.

**Any data migration?**
**Yes — the first one.** `prisma migrate dev --name create_raw_events` creates `raw_events`
with the composite primary key and one index (`site_id, received_at`). It ran against both a
Neon dev branch and a separate Neon test branch (`TEST_DATABASE_URL`). There is no existing
data to migrate; this is a `CREATE TABLE`, not an `ALTER`.

**Any auth implication?**
None. The worker holds no user-facing surface and authenticates to Postgres and Redis only
with connection-string credentials from env.

**Does this touch existing behaviour in `apps/web`?**
One line, deliberately: `redis.ts` now re-exports `INGEST_QUEUE_KEY` from
`packages/shared` instead of defining it. No importer in `apps/web` changed, and
`check-ingest-imports` is still clean. See the scope note below — this was flagged before it
was made, not discovered after.

**What did we deliberately not do?**
Everything in slice 4: recovering orphaned processing entries on worker restart (task 16,
T-20), retrying with growing delay when Postgres is down (task 17, T-22 — blocked on where
the worker actually runs in production, still `undecided`), and exposing queue depth as a
health number (task 18, T-24).

---

## How this was proved — every test in tasks 14 and 15 passed on arrival

Neither task had a genuine red step, and that is worth knowing before trusting the green
suite. In both cases the implementation existed before the test could run at all:

- **Task 14** — the repository and its test were written together in a session that halted
  waiting for `TEST_DATABASE_URL`. When the human supplied it, the test ran and passed
  immediately; no code changed in between.
- **Task 15** — cycle 1's only failure was `Cannot find module './drain'`, which is a broken
  red (missing file), not a real one. By cycle 2 the implementation was complete and every
  test passed straight away.

**A test that has never been seen to fail is not evidence**, so each one was instead proved by
deliberately breaking `drain.ts` and confirming the right test caught it, then reverting:

| Mutation to `drain.ts` | Test that caught it | Failure |
|---|---|---|
| `insertRawEvents(prisma, rows.slice(0, 3))` | T-18 | 3 rows, expected 100 |
| `receivedAt: new Date()` instead of `new Date(event.receivedAt)` | T-19 | **200 rows, expected 100** |
| `for (;;)` instead of a 100-iteration bound | T-21 | 250 consumed, expected ≤100 |
| `JSON.parse(raw)` instead of `safeJsonParse(raw)` | malformed-entry test | `SyntaxError` thrown out of `drain` |

**This is a weaker form of evidence than a real red/green cycle, and it should be read as
such.** A mutation test proves the code *can* fail in the way the test checks for; it does not
prove the test would have caught every way the code could have been wrong on a first attempt.
The T-19 mutation is the one that matters most: re-stamping `receivedAt` in the worker turned
100 events into 200 rows — the exact silent double-counting `design.md` names as the
highest-consequence detail in the entire spec.

Task 14's two repository tests were proved the same way, against the real behaviours they
exist for:

| Mutation to `insertRawEvents` | Test that caught it | Failure |
|---|---|---|
| Removed `ON CONFLICT (...) DO NOTHING` | replay test | `23505 duplicate key value violates unique constraint "raw_events_pkey"` |
| Truncated the insert to `events.slice(0, 1)` | batch test | `Expected length: 100 / Received length: 1` |

---

## A real bug was caught by review, not by a test

`drain.ts` called `JSON.parse(raw)` directly while a comment beside it claimed a malformed
entry could never wedge the cycle. That claim was false: a syntactically invalid entry threw
*before* the `LREM`, so it stayed on the processing list and would be re-read and re-thrown on
every later cycle, forever — a permanently stuck queue, silently. No test caught this; it was
found reading the code against its own comment.

Fixed by wrapping the parse in `safeJsonParse`, which returns `undefined` on a throw instead of
propagating it, so a syntax failure and a schema failure both fail on the same path (dropped,
not stuck). **A comment claiming a safety property the code does not have is worse than no
comment** — it is the thing that makes a reviewer stop checking.

The malformed-entry test itself has **no test ID in `design.md`**, on record and deliberately:
`design.md`'s own rule is that an untested behaviour does not get built, but task 15's
description explicitly requires re-validating the payload on process, so the gap is in the
test table, not in the code. **Worth adding an ID for at this gate**, not before.

---

## Scope was widened once, with approval — the queue key left `apps/web`

`design.md`'s slice 3 blast radius says **"no changes under `apps/web`."** One line broke that:
`INGEST_QUEUE_KEY` moved from `apps/web/src/server/lib/redis.ts` into
`packages/shared/src/queue.ts`, and `redis.ts` now re-exports it.

This was raised at the point it was reached, not discovered after the fact. The reasoning: the
queue key names a Redis list that two separate processes — `apps/web`'s ingest route and
`apps/worker`'s drain — have to agree on without importing each other's code. A copy of the
constant in each app can drift silently: the worker's own tests would keep passing against the
worker's own copy while production ingest wrote to a list nothing was actually draining. No
importer inside `apps/web` changed path, so `check-ingest-imports` stays clean and nothing in
the route's import graph widened.

---

## Test revisions — two this slice, both in `drain.test.ts`

Full text is in `implementation.md`'s Test revisions table (dated 2026-07-29, the `drain.test.ts`
row). Neither weakens an assertion; both are recorded because `.claude/rules/testing.md` treats
every test revision as needing scrutiny.

1. **Fixture identity and run-scoping changed.** The original fixture used a
   `t-18-<runId>-` prefix as each event's `eventId`, mirroring the pattern already used in
   `raw-events.repository.test.ts`. But `drain.ts` calls `BufferedEventSchema.parse()` on the
   fixture (correctly — the payload has to look like something the route really produced), and
   `eventId` is `z.string().uuid()`. A prefixed string is not a valid UUID, so the fixture
   failed schema validation before `drain()` was ever reached. **The coder agent found this and
   stopped rather than editing the test itself** — correctly, since editing a test is not the
   coder's to do. Fixed by giving every event a real `crypto.randomUUID()` and moving run
   scoping onto a unique `siteId` instead (no format constraint beyond "no control
   characters"), with cleanup and the final row-count query changed to match.
2. **Test timeout raised from Bun's 5s default to 60s.** `drain()` does one Redis round trip
   per queued entry — an `LMOVE`, then later an `LREM` — rather than a single batched call,
   which is roughly 200 round trips to the hosted Upstash instance for a batch of 100.
   `design.md`'s own note that integration tests cross the internet is the stated reason to
   raise a *test's* timeout rather than loosen the production `commandTimeout`.

---

## Two things need a decision at this gate

> **Both were fixed after this section was written**, on the human's instruction at the gate.
> The findings below are kept as the record of what was measured and why, because the
> diagnosis in item 2 turned out to be partly wrong and that is worth knowing. See
> **Deferred work** items 1 and 2 for what actually landed: `drain` now costs 3 round trips
> per cycle instead of ~200 and the worker suite runs in **7s**, and pipelining — not the
> `--concurrency=1` that was added alongside it — is what removed the flake.

1. **`drain` does one Redis round trip per queued entry.** 100 `LMOVE`s then up to 100
   `LREM`s — about 200 round trips per cycle of 100 — is why the worker suite takes roughly
   69 seconds, and it makes the suite genuinely load-sensitive: one run came back **5 pass / 1
   fail at 504 seconds**, where the identical code ran **6 pass / 0 fail at 69 seconds** minutes
   later on the same machine. **`redis.pipeline()` would send the same commands in one round
   trip with the same per-command atomicity that made `LMOVE` the right primitive in the first
   place** — a small, semantics-preserving fix. Not done here because `design.md` does not ask
   for it, and this slice was already at the gate.
2. **`turbo run test` across the whole repo is intermittently red.** `apps/worker`,
   `packages/db`, and `apps/web` now all run database and Redis tests in parallel against the
   same hosted Neon branch and the same hosted Upstash instance. Each workspace's suite passes
   **alone**, every time. Together, one run timed out a `packages/db` test at 5021ms against a
   5s default; a separate run timed out that test **and** failed a `web` Redis test with
   `ETIMEDOUT`. This slice made it worse, not better, by adding a third workspace of real
   database/Redis tests into the same parallel run. **A red `turbo run test` needs the failing
   workspace re-run alone before it's believed** — otherwise a real regression and ordinary
   network contention look identical.

---

## Still open from earlier slices, unchanged by this one

- **There is no CI in this repo.** No `.github/workflows`, `CI/CD provider` still `undecided`
  in `tech-stack.yaml`. The import checker from slice 2b works and fails correctly when run by
  hand, but nothing runs it on a pull request, so the ADR-005 tripwire does not block a merge.
- ~~**Where the worker runs in production is still `undecided`.**~~ **Settled 2026-07-30: a
  persistent Fly Machine** ([ADR-016](../../docs/adr/016-fly-machines-for-the-worker.md),
  `tech-stack.yaml` v6). This is the decision task 13 deferred. It shipped **after** slice 3
  merged, as its own docs-only PR
  ([#10](https://github.com/Ashutosh6393/enumerator/pull/10), slice 3b) — no file under `apps/`
  or `packages/` changed, so slice 3's reviewable source surface is unaffected either way.
  **Task 17's shape is now fixed: growing in-process backoff, failure count held in the loop,
  not persisted.** Vercel Cron was the real alternative and lost on exactly that point.
  `docs/adr/README.md` also gained the ADR-015 row it had been missing since 2026-07-28.

---

## Verify it yourself

```bash
cd apps/worker && bun test                  # expect 6 pass, 0 fail (~8s, after pipelining)
cd packages/db && bun test                  # expect 2 pass, 0 fail
bun run test                                # whole repo, serialized — expect 4/4 tasks (~20s)
bun x turbo run typecheck                   # expect 4/4 workspaces clean
bun run check-ingest-imports                # expect exit 0, "clean" — apps/web's import path is unchanged
```

**Failure case to check by hand:** run `cd apps/worker && bun run src/index.ts` from a shell
with `DATABASE_URL` or `REDIS_URL` unset. It should exit immediately with a Zod validation
error naming the missing variable — not start and fail silently on the first drain cycle.
That fail-fast behaviour is what `env.ts` exists for.

**Use `bun run test` from the root, not `bun x turbo run test`.** Only the root script passes
`--concurrency=1`; the bare turbo command still runs the workspaces in parallel and can still
flake against the shared hosted Redis and Neon branch. See Deferred work item 2.

---

## Documentation updated

- [x] `specs/004-buffered-ingest/implementation.md` — tasks 12–15 marked `done` with commit
      hashes, slice 3 marked complete and at the human gate, session notes and the two test
      revisions appended. Shipped in the same commits as the code.
- [ ] `specs/004-buffered-ingest/design.md` — not touched. The malformed-entry test has no
      test ID there, on record above — worth adding one at this gate, not done in this slice.
- [ ] `docs/adr/` — no new or superseded ADR. Slice 3 builds what ADR-004 and ADR-010 already
      specify; nothing here changed a decision.

---

## Deferred work (this slice)

1. ~~**`redis.pipeline()` for `drain`'s per-entry round trips.**~~ **Done** — the human asked
   for it at the gate rather than deferring it. `drain` now costs 3 round trips per cycle
   (`LLEN`, one pipelined batch of `LMOVE`, one pipelined batch of `LREM`) instead of ~200.
   The worker suite went from ~69s to **7s**. Semantics are unchanged: a pipeline batches
   delivery without merging commands, so each `LMOVE` is still atomic server-side, which is
   the property that made `LMOVE` the right primitive over `LPOP` + `RPUSH`.
2. ~~**The whole-repo `turbo run test` flake.**~~ **Done**, and the diagnosis was wrong in an
   instructive way. The root `test` script now passes `--concurrency=1`, but **that is not
   what fixed it — the pipelining was.** With `drain` holding ~200 round trips open against
   Upstash for ~60s, it overlapped everything else; at 7s the contention window mostly
   disappears. Measured after pipelining: 3/3 green serialized (~19s) *and* 3/3 green
   parallel (~10s). Serialization was kept anyway, deliberately, because the cause is
   structural rather than fixed: slice 4's **T-22 deliberately makes Postgres unreachable**,
   which is exactly the test that will disturb a parallel neighbour. It costs ~9s of wall
   time. Note the flag cannot be pinned in `turbo.json` — concurrency is CLI-only, so
   `bun x turbo run test` still runs parallel and can still flake.
3. **A test ID for the malformed-entry behaviour.** `design.md`'s test table has no row for
   "a malformed queue entry is dropped without wedging the cycle," even though task 15's
   description requires it and a test now covers it. Add T-2x (or fold into an existing ID) at
   the gate.
4. **The `pg-connection-string` `sslmode=require` deprecation warning**, noted during task 12
   and unchanged since: it now prints on every worker and `packages/db` test run too, since
   both connect through the same style of connection string. Noise, not a failure — lives in
   the connection string, not the code.

---

# Slice 4 — the pipe survives a crash

- **Slice:** 4 of 4 (**complete**) · **Branch:** `feat/worker-resilience`
- **Spec:** `design.md` · **ADRs touched:** none new — this slice builds task 17 to the shape
  ADR-016 already fixed (growing in-process backoff, no persisted failure count).
- **Tasks:** 16, 17, 18 — all `done`
- **Tests:** 84 → 91 declarations (`check-test-count.sh` exit 0, nothing dropped). Whole-repo
  `bun run test` 4/4 tasks green; `bun x turbo run typecheck` 4/4 workspaces clean;
  `bun run check-ingest-imports` clean (this slice never touches the route). `docs:check` in
  sync. **Test revisions this slice: none.**
- **Size:** 4 non-test source files, **140 lines added / 18 deleted** —
  `apps/worker/src/drain.ts` (modified), `apps/worker/src/index.ts` (modified),
  `apps/worker/src/retry-delay.ts` (new), `apps/worker/src/health.ts` (new). Inside the 5–7
  file / 500-line limit in `.claude/rules/git.md`, with the test files (+294 lines across 3
  files) excluded from that count as usual.

---

## TL;DR

**Kill the worker mid-batch and every event still lands in Postgres exactly once, and the
queue's backlog is now a number you can read instead of a guess.** That is slice 4's stated
acceptance test in `design.md`. `recoverProcessing()` moves anything stranded on the
processing list back onto the queue at boot, the drain loop backs off 1s→60s instead of
hammering a down Postgres every second, and `queueDepth()` reads the queue list's length,
logged every 30th cycle.

Two things a reviewer needs before approving, both below in full: **`index.ts` carries none
of this slice's test IDs**, so two real defects in it were caught only by a second reader, not
by the green suite — and **the acceptance test was never run as a literal `kill -9`**, because
Windows cannot deliver a signal to another process the way the design assumes.

---

## What changed

| File | Reason |
|---|---|
| `apps/worker/src/drain.ts` | `recoverProcessing(redis, queueKey)` — LMOVEs everything on the `:processing` list back onto the queue's near end, oldest-first, so a worker restarting after a crash re-offers stranded entries to the next drain cycle. Replay is safe for the same reason a normal replay is (T-19): the queue payload still carries the original `receivedAt`, so a recovered entry's composite key is unchanged and the conflict-ignore insert drops the duplicate rather than double-counting it. |
| `apps/worker/src/retry-delay.ts` | New. `retryDelayMs(consecutiveFailures)` — 1s doubling, capped at 60s. The failure count is deliberately **not** persisted; ADR-016 rejected the Vercel Cron shape specifically because that would force the count into Redis or Postgres, giving the worker state it doesn't otherwise need. |
| `apps/worker/src/health.ts` | New. `queueDepth(redis, queueKey)` — one `LLEN` on the queue list only, not the queue plus the processing list. |
| `apps/worker/src/index.ts` | Modified twice this slice, once per task. Task 16 wires `recoverProcessing()` and `drain()` into the boot sequence at all — task 15 built `drain()` but never called it, so the worker previously booted, handled signals, and drained nothing. Task 17 wraps the drain call in try/catch, tracks `consecutiveFailures` in a loop-local variable, and waits `retryDelayMs(consecutiveFailures)` instead of the fixed poll interval after a failure. Task 18 logs `queueDepth()` every 30th successful cycle. |

Supporting, not part of the reviewable surface: `apps/worker/src/drain.test.ts` (+187, the
T-20 and T-22 tests), `apps/worker/src/health.test.ts` (new, 66 lines),
`apps/worker/src/retry-delay.test.ts` (new, 42 lines), `specs/004-buffered-ingest/
implementation.md` (task rows, session reasoning — see "Documentation updated" below for
what it does **not** yet reflect).

### How it fits together

`retry-delay.ts` is a pure function the loop in `index.ts` calls on a caught failure.
`health.ts` is a pure Redis read the loop calls on a timer. `drain.ts`'s new export,
`recoverProcessing`, runs once before the loop starts. None of the three know about each
other — `index.ts` is what wires all three into the one long-lived process.

---

## QA

**Is the acceptance criterion in `design.md` actually met?**

`design.md`: *"kill the worker mid-batch, restart it, and every event lands exactly once.
Queue depth is readable as a number."* Two different things, tested to two different
standards:

- **Exactly-once across a crash — covered by T-20**, but not by literally killing a process.
  The test seeds the crash state directly against Redis and Postgres: it RPUSHes straight onto
  the `:processing` list (as if an earlier `LMOVE` had already run) and pre-inserts 4 of the
  10 events into `raw_events` (as if that batch's insert had already succeeded before the
  simulated crash). A `recoverProcessing()` that duplicated every recovered entry — not just
  the never-inserted ones — would fail this test; a version that only ever left never-inserted
  entries behind would not have caught that. **This is a strong test of the property, run
  against a fixture rather than a real killed process.**
- **Depth readable — covered by T-24 at the function level only.** `health.test.ts` proves
  `queueDepth()` returns the right number. **Nothing tests that the running worker actually
  logs it** — there is no test on `index.ts` at all, covered below.
- **A literal `kill -9` mid-batch was never performed on this branch.** Task 13's session
  notes (slice 3) already established that Windows cannot deliver SIGTERM the way a handler
  can see it, and SIGINT only reaches a handler through a real console Ctrl+C, not a signal
  sent to another process. That limitation is unchanged here. The graceful-shutdown and
  recovery path this slice depends on for a *real* crash still needs confirming by actually
  killing the process on the Fly Machine it will run on (ADR-016) — this branch proves the
  recovery logic against a simulated crash state, not the OS-level kill.

**What happens when it fails?**

- **A malformed queue entry** — unchanged from slice 3; still dropped, not stuck (the
  `safeJsonParse` fix from task 15).
- **A crash mid-cycle** — now recoverable at the next boot: `recoverProcessing()` moves
  everything on the processing list back to the queue before the loop starts, once.
- **Postgres unreachable** — `drain()` throws, `index.ts` catches it, logs the message (never
  the error object — a Prisma connection error can carry a connection string, same rule as
  the ingest route in slice 1), and waits `retryDelayMs(consecutiveFailures)` before the next
  attempt instead of retrying at the normal 1s poll interval. Entries stay on the processing
  list, recoverable, until a cycle succeeds.
- **Redis unreachable** — unchanged; still not handled anywhere in this pipe.

**Any data migration?**

None. No schema change this slice.

**Any auth implication?**

None. Nothing here touches a request path or a credential.

**Does this touch existing behaviour?**

`drain()`'s existing export is unchanged — this slice only adds a new export
(`recoverProcessing`) alongside it. The loop in `index.ts` changes shape (try/catch, variable
delay, periodic depth log) but its externally visible behaviour — drain, sleep, repeat until
shutdown — is the same.

---

## Every test was proved by mutation, not by observing green

All six new tests (2 in `health.test.ts`, 3 in `retry-delay.test.ts`, and the T-20 recovery
test in `drain.test.ts` — T-22 is discussed separately below) passed the moment they were
written. That is not evidence on its own; each was proved instead by breaking `drain.ts` or
`retry-delay.ts` and confirming the right test caught it, then reverting:

| Mutation | Test that caught it | Failure |
|---|---|---|
| `recoverProcessing` returns 0 without moving anything | T-20 | expected 10 recovered, got 0 |
| `recoverProcessing` duplicates instead of moving (LPUSH a copy, leave the original) | T-20 | processing list not empty: expected 0, got 10 |
| Drop the `Math.min` ceiling from `retryDelayMs` | T-22 unit | delay `5.36e+303` ms against a 60000 bound |
| `retryDelayMs` returns a constant `1000` | T-22 unit | strict growth failed: expected > 1000, got 1000 |
| `queueDepth` sums queue + processing | T-24 | expected 3, got 5 |
| `queueDepth` returns a constant `0` | T-24 | expected 3, got 0 |

The `queueDepth` → `0` mutation is worth a sentence on its own: a health number stuck at zero
looks identical to a healthy, empty queue, which is exactly the failure mode this number
exists to catch — the mutation that most needed catching is also the one closest to a real
bug that would ship silently.

---

## Two defects caught by review, not by any test

`index.ts` has no test IDs against it, so reading it was the only gate for anything wired
into the entry point. Both were in the first version and were fixed before commit:

1. **The loop spun.** The first version called `drain()` with no pacing on an idle queue, so
   it issued `LLEN` as fast as the event loop turned — against a **hosted Upstash instance
   billed per command**. Fixed by keeping the existing idle-sleep pacing and only varying its
   length on failure.
2. **Shutdown abandoned an in-flight cycle.** An early version raced `drain()` itself against
   the shutdown promise, so a cycle could be dropped mid-insert with the clients closed
   underneath it — recoverable by task 16's own `recoverProcessing()`, but it made the
   graceful shutdown pointless, since the whole point of handling the signal is to finish the
   cycle already in hand. Fixed by keeping the race on the *idle sleep* only, never on
   `drain()` itself.

A third was caught the same way in task 18: the first cut of the depth log only printed on
change, which goes silent for a queue holding steady at a non-zero depth — the same failure
as a depth hardcoded to `0`, reached a different way, and it looks healthy by omission. Fixed
by logging unconditionally every 30th cycle instead.

**Worth naming the pattern directly: three of the four defects found in this slice were in
the one file with no test coverage, and all three were found by a second reader, not the
author.** That is not a coincidence a reviewer should read past — it is the argument for
treating `index.ts` as needing more scrutiny per line than the tested modules, not less.

---

## Scope was widened twice this slice, both raised before the work started

`design.md`'s stated blast radius for slice 4 is `drain.ts` and `health.ts` only.

- **`index.ts` was modified, with the human's approval before any code was written.** Task 15
  (slice 3) built `drain()` but never called it from the entry point — the worker booted,
  registered signal handlers, and sat idle forever. Tasks 16 and 17 have nowhere to run
  without wiring it in.
- **`retry-delay.ts` was added as a fourth file.** The coder's first instinct was to put
  `retryDelayMs` inside `drain.ts`; it went in its own module instead because the test agent
  had already written `retry-delay.test.ts` (`code-style.md`'s colocation rule), and because
  `drain.ts`'s exports are all draining concerns while a backoff curve is a different one.
  Slice 4 is 4 non-test files as a result, still inside the 5–7 file limit.

---

## Verify it yourself

```bash
cd apps/worker && bun test          # expect 13 pass, 0 fail in the new/changed files
bun run test                        # whole repo, serialised — expect 4/4 tasks green
bun x turbo run typecheck           # expect 4/4 workspaces clean
bun run check-ingest-imports        # expect exit 0, "clean" — this slice never touches the route
```

**Failure case to check by hand:** with the worker running against a `DATABASE_URL` pointed
at an unreachable host (e.g. a port nothing listens on), watch the log. It should print
`worker drain cycle failed (N in a row): <message> — retrying in <ms>ms` with `<ms>` roughly
doubling each time up to 60000, never the raw error object, and never a connection string.

**What a real crash-and-restart test would need, and why this doesn't do it:** stopping the
process with `Ctrl+C` on Windows exercises the SIGINT handler and the recovery path together,
but not a true mid-batch kill — that requires either WSL/a Linux box, or deploying to the
real Fly Machine and testing there, per the note already on record from task 13.

---

## Documentation updated

- [x] `specs/004-buffered-ingest/implementation.md` — tasks 16–18 marked `done` with commit
      hashes; session reasoning for the blast-radius widening, the two `index.ts` defects, the
      queue-list-only decision, and the two rejected logging shapes all appended. Shipped in
      the same commits as the code.
- [ ] **`implementation.md`'s own bookkeeping was not updated, and this is worth flagging
      before approving.** The "Current task" line at the top of the file still reads "Slice 4
      (tasks 16–18) is next", and the PR slices table still lists slice 4 as `2` files /
      `pending` / no PR — both now stale, since all three tasks are `done` in the table just
      below them. Slice 3's own summary flagged the identical gap (a merge has no commit of
      its own to carry the update) and it recurred here. Not fixed in this document, since
      this document is `summary.md` only — worth a one-line fix in `implementation.md` at the
      same time this PR is raised.
- [ ] `specs/004-buffered-ingest/design.md` — not touched. Nothing in it went stale as a
      result of tasks 16–18.
- [ ] `docs/adr/` — no new or superseded ADR. This slice builds what ADR-016 already decided.

---

## Deferred work

1. **`drain()` and `queueDepth()` both `LLEN` the same key.** Not collapsed: doing so would
   make `drain()` return a count it has no other reason to return, coupling a drain cycle to
   a health concern. The cost of leaving them separate is about one extra Redis command per
   30 seconds, not per second.
2. **The first depth line appears at roughly 30 seconds, not at boot.** The cycle counter
   increments before the modulo check, so a worker starting into an existing backlog stays
   quiet for the first half-minute. A one-line reorder would fix it; the boot sequence already
   logs the recovered-entry count separately, so boot itself is not silent.
3. **Queue depth counts the queue list only.** A depth of `0` while entries sit stranded on
   the processing list is the design, pinned by `health.test.ts`. If the number this exposes
   is ever meant to answer "how far behind is the worker", rather than "how many events are
   waiting to start", that is a different number and a different test — not an extension of
   this one.
4. **`expect(promise).rejects.toThrow()` hangs indefinitely under this bun version against a
   real Prisma driver-adapter connection failure.** Reproduced in isolation outside the suite;
   T-22 uses a plain `try/catch` instead, verified to resolve in under a second on the
   identical rejection. This is the second `.rejects`-versus-Prisma trap recorded against this
   spec — task 12's session notes (slice 3) already flag that `.rejects` does not work on
   Prisma calls at all; this is a related but distinct failure mode (a hang, not a
   non-recognition) worth keeping on record for whoever next writes a Prisma-failure test here.
5. **No `fly.toml` or `Dockerfile` exists anywhere in this spec.** Deploy configuration lands
   with whichever slice actually deploys the worker — not this one. When it is written:
   `kill_timeout` needs raising above Fly's 5-second default (task 16's insert-before-`LREM`
   ordering means a killed cycle is recoverable, but a timeout that's too tight for an
   in-flight batch to finish still loses the graceful-shutdown benefit), and the entrypoint
   must be PID 1 or `exec` into the worker process, or neither SIGINT nor SIGTERM ever reaches
   the handlers this slice depends on.
6. **There is still no CI in this repo**, carried forward unresolved from slice 2b.
   `check-ingest-imports` exists, works, and is clean against this diff, but nothing invokes
   it — or anything else — on a pull request, so ADR-005's tripwire still cannot block a
   merge. This slice does not touch that gap either way.
