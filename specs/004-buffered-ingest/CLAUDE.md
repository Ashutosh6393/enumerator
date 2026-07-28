# CLAUDE.md — Buffered Ingest

Feature-specific instructions. Read this **first**, before `design.md`.

- **Spec:** `specs/004-buffered-ingest/`
- **Source ADR:** `docs/adr/004-buffered-ingest-via-redis.md`
- **Branch:** `feat/buffered-ingest`
- **Workflow:** [`SPEC-WORKFLOW.md`](../../SPEC-WORKFLOW.md) — the loop, retry limits, and
  file ownership rules apply here in full.

---

## Context

This builds the event collection pipe: a tracking script on a customer's page, a public
ingest endpoint, a Redis buffer, and a worker that batches events into Postgres. It is build
step 1 — nothing else in the product exists yet, so this spec establishes the file layout and
the patterns every later spec follows.

---

## Before writing anything

1. Read `design.md` — scope, files touched, slice plan, test cases.
2. Read `implementation.md` — this is the source of truth for current state.
3. If any task is `blocked`, **stop and report it.** Do not start other tasks.
4. Confirm you are on `feat/buffered-ingest`.
5. **Before touching `apps/web`, read the relevant guide in `node_modules/next/dist/docs/`.**
   `apps/web/AGENTS.md` says this version of Next.js has breaking changes against your
   training data. Route handler signatures are exactly where that bites.

---

## Which agent am I?

| If you are the… | You may write | You may **never** write |
|---|---|---|
| Test agent | `*.test.ts` | source files |
| Coder agent | source files, `implementation.md` | **any test file** |

If you are the coder agent and you believe a test is wrong: **stop and escalate.**
Do not edit it, skip it, or weaken the assertion. That path produces a green suite that
proves nothing, and it is the single failure mode this workflow exists to prevent.

---

## Reference implementations

There are none. `apps/web` is an unmodified Next.js starter — `layout.tsx`, `page.tsx`,
`globals.css` and nothing else. `packages/db`, `packages/shared`, and `apps/worker` do not
exist yet.

**This means you are writing the reference implementation, not following one.** Match
`tech-stack.yaml` → `server.folder_structure` exactly. The next five specs will copy whatever
shape you leave behind, so a wrong shape here is not a local mistake.

| Concern | Follow |
|---|---|
| Folder layout | `tech-stack.yaml` → `server.framework.folder_structure` |
| Layering | `.claude/rules/code-style.md` — routes → controllers → services → repository |
| Schemas | `.claude/rules/errors-and-validation.md` — parse at the boundary, `z.infer` |
| Tests | `.claude/rules/testing.md` — colocated `*.test.ts`, behaviour-named |

---

## Patterns for this feature

### The ingest route is exempt from the layering rule

`apps/web/src/app/api/e/route.ts` is **deliberately a layer of one** (ADR-005,
`tech-stack.yaml` → `ingest_exception`). It does not get controllers, services, or a
repository.

**It must never import — directly or transitively — Prisma or `packages/db`, Better Auth, or
anything under `src/server/{controllers,services,repository}`.** `scripts/check-ingest-imports.ts`
enforces this in CI. Do not "fix" the route into compliance with the layering rule — that is the
mistake ADR-005 predicts by name.

> **This is a deny-list, and that is deliberate** (settled 2026-07-29). An earlier revision of
> this file listed four permitted imports — Redis, the hash, the site cache, the shared schema.
> That list was a snapshot of what the route needed *before* ADR-008's origin check and rate
> limit existed, and slice 2 legitimately took the route to eight imports. An allowlist has to be
> edited every time the spec adds a module, and a tripwire that gets edited on every bump stops
> being a tripwire.
>
> ADR-005's actual rule is already a deny-list: *"must not import anything from the rest of the
> app. No ORM, no auth code, no shared services."* The four-item sentence beside it is
> illustrative, and inconsistent with itself — the ADR's own "Testing seams" section names only
> two of the four. What makes extraction expensive is reaching the database, auth, or the app's
> inner layers. Small sibling helpers in `server/lib/` do not. **No ADR supersedes ADR-005; this
> clarifies which of its two phrasings is the rule.**

### `received_at` is stamped by the route

Not the worker. Not the database default. The route. The primary key is
`(event_id, received_at)`, so a replayed event whose timestamp is reassigned writes a second
row and the conflict-ignore does nothing. This is the highest-consequence detail in the spec.

### Every response is 204 with an empty body

Valid, malformed, forged, rate-limited — all identical from outside. Never return an error
body, never return a different status, never log the payload. Tests assert on whether the
event was enqueued, not on the status code.

### The IP is an input, never an output

It goes into the hash and (later) a country lookup, then it is gone. No IP column, no IP in
logs, no IP in the Redis payload, no IP in an error message. `.claude/rules/security.md`
applies with full force — this is the promise the entire product rests on.

### Other constraints

- Layer order is `route handler → controllers → services → repository` for everything
  **except** the ingest route. Only the repository layer imports the Prisma client.
- Raw SQL is allowed **only** in `apps/worker/src/raw-events.repository.ts`, and only for the
  bulk insert. Every raw statement needs a test against a real test database — the type
  system does not check them (ADR-010).
- Validate every boundary with Zod. Derive types with `z.infer` — do not hand-write them.
- The buffer is a **plain Redis list, not BullMQ** (`tech-stack.yaml` →
  `not_for_the_event_buffer`).
- Namespace every Redis key `<app>:<domain>:<id>` and give every cache key an explicit TTL.
- Check `tech-stack.yaml` before adding a dependency. The Redis client is an **open question
  in `design.md` — do not pick one yourself.**

---

## Don't

- Don't build anything not in `design.md`. New ideas go to **Deferred work** in `summary.md`.
- Don't skip tests, and don't write code before the failing test exists.
- Don't mark a task `done` yourself — the test agent confirms the pass.
- Don't continue past a `blocked` task.
- Don't batch documentation updates; they ship in the same commit as the change.
- **Don't mock Redis or Postgres in the drain tests.** ADR-004's testing seam is explicitly
  "against a real Redis and a real test database". A mocked buffer proves nothing about the
  property being tested.
- **Don't add pings, `sendBeacon`, visibility handling, or SPA navigation to the script.**
  That is ADR-007 and build step 2. The script here sends one pageview and stops.
- **Don't add an `is_bot` column or any bot check.** ADR-009, build step 9.
- **Don't partition the table.** ADR-010, build step 8. The composite key now, the
  partitioning later.
- **Don't create a `sites` table.** ADR-011, build step 5. Site IDs come from env here.
