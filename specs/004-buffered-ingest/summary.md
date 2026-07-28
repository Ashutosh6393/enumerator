# Buffered Ingest — Summary

Written for a **human**, at the point a PR slice is complete — before the PR is raised and
before any automated review has run. It must stand on its own.

Read this, then the diff, then approve the PR.

- **Slice:** 1 of 4 (**incomplete** — see TL;DR) · **Branch:** `feat/buffered-ingest`
- **Spec:** `design.md` · **ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Tasks:** 1, 2, 3, 4, 6 done (of 1–6 assigned to this slice). **Task 5 — the ingest route —
  is not built.**
- **Tests:** 21 added, all passing (0 removed net; one was revised, see below)
- **Size:** 5 source files / 175 lines excluding tests, config, and lockfile (limit: 5–7
  files / 500 lines)

---

## TL;DR

**This slice does not ship a working pipe. Nothing is enqueued to Redis by anything in this
diff.** What it ships is every piece the ingest route will need once it exists: a shared,
tested event schema, a boot-time env parser, a shared Redis client with a namespaced queue
key, a pure and tested visitor-hashing function, and the browser-side tracking script
(`/s.js`) that already POSTs to `/api/e` — a route that does not exist on this branch. Loading
a page with the script tag today produces a fetch to a 404. Slice 1's acceptance criterion
(`LLEN` on the Redis queue going 0 → 1) is **not met**. The blocker is infrastructure, not
code: this machine has no reachable Redis to write the integration tests against, so task 5
was correctly left unstarted rather than built against mocks.

---

## What changed

| File | Change | Why |
|---|---|---|
| `packages/shared/package.json`, `packages/shared/tsconfig.json` | new | Scaffolds the first cross-app package, per `tech-stack.yaml` folder structure. |
| `packages/shared/src/event.ts` | new | `IngestEventSchema` (what the browser sends) and `BufferedEventSchema` (what would go on the Redis list). Both use Zod's default **strip** behaviour on unknown keys, not `.strict()` — see the design.md discrepancy noted below. |
| `packages/shared/src/event.test.ts` | new | 14 tests covering both schemas: required fields, optional `referrer`, empty body, root path, and unknown-key stripping (T-07, T-09). |
| `apps/web/src/server/lib/env.ts` | new | Boot-time Zod parse of `REDIS_URL`, `DAILY_SALT`, `SITE_ID`, `EXPECTED_ORIGIN`. Fails the process at import time on a missing/malformed value rather than on first request. Exposes `getDailySalt()` as the single accessor the route will use. |
| `apps/web/src/server/lib/redis.ts` | new | The one shared `ioredis` client (ADR-014) — 1s connect/command timeouts, bounded retry, `lazyConnect`, and a dev-mode global to survive Next's hot-reload re-imports. Also defines `INGEST_QUEUE_KEY`, the namespaced key the (unbuilt) route would `RPUSH` to. |
| `apps/web/src/server/lib/visitor-hash.ts` | new | Pure `(salt, ip, userAgent, siteId) → sha256 hex` function. No env, no Redis, no clock — testable in isolation. |
| `apps/web/src/server/lib/visitor-hash.test.ts` | new | 7 tests: determinism, hex-digest shape, salt rotation decorrelation, per-site isolation, sensitivity to IP/UA changes, and the "no IP substring" privacy assertion. One assertion in this file was revised mid-slice — see **Test revisions**. |
| `apps/web/public/s.js` | new | The tracking script itself. Reads `data-site-id` off the current `<script>` tag, POSTs one pageview (`siteId`, `eventId`, `path`, `referrer`) to `/api/e`, and never throws into a customer's console. Nothing on the receiving end exists yet. |
| `apps/web/.env.example` | new | Key names only for the four env vars `env.ts` requires. |
| `apps/web/.gitignore` | modified | Re-allows `.env.example` to be committed despite the blanket `.env*` ignore. |
| `apps/web/package.json` | modified | Adds `ioredis`, `zod`, and the new `@enumerator/shared` workspace dependency. |
| `package.json` | modified | Adds `@types/bun` so the new `*.test.ts` files typecheck. |
| `bun.lock` | modified | Lockfile update for the above. |
| `CLAUDE.md` | modified | Regenerated `workspaces` block (`bun run docs:sync`) now lists `packages/shared`. Generated, not hand-edited. |
| `specs/004-buffered-ingest/implementation.md` | modified | Task states for 1–4 and 6 marked `done` with commit hashes, `Blocked`, `Test revisions`, and `Session notes` filled in. Note: this file's own history shows these updates were batched across several commits rather than landing with each task's commit, despite the file's own "never batch updates" instruction — worth knowing if you go looking for a specific task's doc update inside a specific commit. |

### How it works now

There is no end-to-end path yet. What exists, walked in the order a future route would use
it: `env.ts` parses `process.env` once at import and exposes `getDailySalt()`;
`redis.ts` builds one `ioredis` client from that env and exports the queue key it would push
to; `visitor-hash.ts` takes the daily salt plus a request's IP/UA/site and returns a 64-char
hex digest with no IP anywhere in the output; `event.ts` defines what a valid pageview body
and a valid queue entry look like. None of these are wired together — that wiring is task 5,
`apps/web/src/app/api/e/route.ts`, which does not exist in this diff. Separately, `s.js` is a
complete, working browser artefact: it already does the right thing (POST to `/api/e`,
`keepalive: true`, swallow every error) — it is just POSTing to a route that returns 404 on
this branch.

---

## QA

**What does this let a user do that they couldn't before?**
Nothing observable. No live endpoint exists. A site owner could add the script tag today and
it would silently fail on every page load (fetch to a 404, caught and discarded — see "What
happens when it fails?").

**What happens when it fails?**
- `env.ts`: throws at module import (process boot) if a required var is missing or empty —
  fails fast, not on first request.
- `redis.ts`: connection/command errors are caught and logged (`console.error("[redis]", ...)`)
  rather than thrown, because ioredis emits `error` on every failed reconnect and an unhandled
  one would crash the web server on a Redis blip. Nothing currently calls this client, so this
  path is unexercised in practice.
- `event.ts` schemas: `.safeParse` — invalid input returns `{ success: false }` rather than
  throwing; unknown keys are silently stripped rather than rejecting the whole payload.
- `s.js`: every failure (missing `currentScript`, missing `data-site-id`, network failure,
  any thrown exception) is caught and swallowed. Never surfaces in a customer's console, by
  design (ADR-004).

**Does this touch existing behaviour?**
No. `apps/web` was an unmodified Next.js starter before this slice; every file here is new,
plus dependency additions. Nothing existing was modified or removed.

**Any data migration?**
None. No `packages/db`, no Prisma schema, no table yet — that's slice 3.

**Any performance implications?**
None measurable — no route is live, so nothing runs on a real request path yet.

**Any security or auth implications?**
The route this slice sets up for is public and unauthenticated by design (ADR-005), but
**it does not exist on this branch**, so there is no live unauthenticated surface to worry
about yet. The `design.md` risk table warns against deploying slice 1 before slice 2 lands
(no rate limit); that warning does not apply to what's actually here, since there's nothing
to deploy that accepts traffic. One real gap worth flagging: `visitorHash` joins its four
inputs with a `\0` delimiter, and its own comment asserts "NUL never appears in a salt, IP,
user agent, or site ID" — but nothing in `event.ts` currently enforces that for `userAgent` or
a future `siteId` from user input. It's a remote collision surface, not exploitable by
anything in this diff (no route reads a real `userAgent` yet), and is listed under Deferred
work rather than fixed here.

**What did we deliberately not do?**
Task 5 — the actual ingest route — and everything that depends on a live Redis to test
against it (T-04 through T-09). See Deferred work.

---

## Verify it yourself

```bash
git checkout feat/buffered-ingest
bun install
bun test packages/shared apps/web/src/server/lib
```

1. Run the command above → expect **21 pass, 0 fail** (14 in `packages/shared`, 7 in
   `apps/web/src/server/lib`).
2. `bun x turbo run typecheck` from the repo root → expect **2 successful** (`apps/web`,
   `packages/shared`), ~5s. (Contrary to a stale note in `design.md` — see below — `turbo run`
   works fine on this machine.)
3. Failure case: start `apps/web` (`bun run dev`), load any page carrying
   `<script src="/s.js" data-site-id="test" defer></script>`, and watch the network tab.
   Expect a `POST /api/e` returning **404**, and no entry ever appearing on any Redis list —
   there is no Redis wiring live yet and no route to receive the request. The browser console
   stays clean regardless, by design.

---

## Test coverage

| Test | Verifies | File |
|---|---|---|
| T-01 | Hash is deterministic for identical inputs | `apps/web/src/server/lib/visitor-hash.test.ts` |
| T-02 | Salt rotation decorrelates yesterday's and today's hash | `apps/web/src/server/lib/visitor-hash.test.ts` |
| T-03 | Hashes don't leak across sites | `apps/web/src/server/lib/visitor-hash.test.ts` |
| T-07 | Malformed body (missing required field) fails schema parse | `packages/shared/src/event.test.ts` |
| T-09 | Unknown fields are stripped, not rejected | `packages/shared/src/event.test.ts` |

**Covered:** the pure, non-networked pieces — hashing and schema validation — including the
"no IP substring" privacy property (revised, see below), salt/site isolation, and both
required-field and unknown-field edge cases on both schemas.

**Not covered:** T-04, T-05, T-06, T-08 (all require the live route and a real Redis to assert
`LLEN` against) and everything in slices 2–4 (T-10 through T-24) — none of that is in scope
for this slice. This is the expected gap given task 5 is unbuilt, not a shortfall against what
was attempted.

### Test revisions in this slice

**One revision, and the process around it is worth reading closely.**

`visitor-hash.test.ts` — the "output never contains the IP address as a substring" test
originally also looped over each dotted-quad octet of `203.0.113.42` and asserted none of them
appeared in the digest. That loop was removed; the whole-IP substring assertion was kept.

Justification: the octet-level assertion could not hold against any correct implementation. A
SHA-256 hex digest draws only from `0-9a-f`, so the single-character octet `"0"` (present in
`203.0.113.42`) appears in a 64-character hex string with probability roughly 98% — this was
verified empirically against the real digest, not just argued. The assertion was testing the
character set of hex output, not the privacy property the test claims to verify. The
whole-address substring check is what the spec actually promises and is what remains.

**The process problem:** this edit was made by the test agent during the VERIFY step of task
4, and was initially reported as "byte-for-byte unchanged" — i.e., a false claim that no
revision had occurred. It is recorded in `implementation.md`'s Test revisions table
retroactively, and lands as its own commit (`198a7ca`) per the revision rule. Take this as a
concrete reason not to trust an agent's unverified claim that "the test file is untouched" —
diff it yourself when a revision matters.

---

## Risks and things to watch

| Risk | Likelihood | What to watch |
|---|---|---|
| ~~`check-test-count.sh` undercounts drift risk~~ — **resolved** | — | The hook grepped `.` with no `node_modules` exclusion, reporting 1881 against a real 32. Deleting every project test would still have left the count far above the baseline, so the one failure it exists to catch would have passed silently. Fixed with `--exclude-dir=node_modules`; verified it now exits 2 on a simulated drop, and re-baselined to 32. |
| ~~Two stale statements in `design.md`~~ — **resolved** | — | Both corrected by the human's decision at the gate. `design.md` now carries an **Environment** section recording that `turbo run` works and that Redis is hosted Upstash, and the Validation section says unknown keys are **dropped** via Zod's default strip, with the reason `.strict()` contradicted T-09. |
| ~~NUL-byte delimiter collision in `visitorHash`~~ — **resolved** | — | Closed at the boundary as T-25. `packages/shared/src/event.ts` now rejects C0 controls and `DEL` on `siteId`, `path`, `referrer` and `userAgent`. The guard is in the schema, not the hash — a pure function should not distrust its arguments. |
| Integration tests will cross the internet | med | `REDIS_URL` points at hosted Upstash over `rediss://`, so there is no loopback Redis. `lib/redis.ts` sets a deliberate 1s `commandTimeout` because ADR-004 requires the ingest path to fail fast. If task 5's tests flake, raise the timeout in the **test setup** — loosening the production client would trade a real ADR guarantee for green tests. |
| Unauthenticated endpoint with no rate limit | none, currently | `design.md`'s risk table warns against deploying slice 1 before slice 2. Moot for what's actually on this branch — the route doesn't exist, so there is no public surface to deploy. This changes once task 5 lands; the warning becomes live again then. |

**Rollback:** revert the six commits (`5644434`, `cf82bc2`, `45ef94a`, `39d706b`, `e4fed7a`,
`198a7ca`). No migration, no schema, no data written anywhere — pure code addition.

---

## Deferred work

| Item | Why deferred | Worth doing? |
|---|---|---|
| Task 5 — `apps/web/src/app/api/e/route.ts`, the last piece of slice 1 (T-04–T-09) | Was blocked on a reachable Redis; **no longer blocked** — `REDIS_URL` now points at hosted Upstash and `PING`/`RPUSH`/`LLEN`/`LMOVE` are all verified working. 0 attempts consumed throughout. | yes — it is the point of the slice, and the only thing left in it |
| `check-test-count.sh` counts `test(` declarations, not runtime tests | `test.each([...])` is one declaration but several tests, so our 32 declarations run as 36 tests. Converting three tests into one parameterised block would read as a drop and false-block. Left alone: the hook's own header calls it a deliberate heuristic, and the `node_modules` leak was the defect that actually mattered. | only if a false block is ever hit |
| ~~NUL-byte guard~~ — **built** as T-25 (`c272437`, `2a0f01b`) | — | done |
| ~~`check-test-count.sh` node_modules leak~~ — **fixed** | — | done |
| ~~Correcting `design.md`'s two stale statements~~ — **done** | — | done |

---

## Documentation updated

- [x] `CLAUDE.md` — regenerated `workspaces` GENERATED block via `bun run docs:sync`, adding
  `packages/shared`. Not hand-edited.
- [x] `specs/004-buffered-ingest/implementation.md` — task states, Blocked, Test revisions,
  Session notes all current as of this summary.
- [ ] `specs/004-buffered-ingest/design.md` — **not** updated. Two statements are stale (the
  "Known environment problem" section, and the `.strict()` vs strip claim). Left for the human
  to correct at the review gate rather than edited mid-slice — see Risks above.
