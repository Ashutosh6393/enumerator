# Enumerator

Privacy-first web analytics. A site owner pastes one script tag and gets a dashboard of how
their site is actually used — no cookies, no personal data, no consent banner.

The thing it sets out to get right that most tools get wrong: **a one-page visit shows a real
duration, not zero.**

Full problem statement, domain vocabulary, and what we are deliberately *not* building:
**[CONTEXT.md](CONTEXT.md)**.

---

## Status

**Prototype. Not deployed, no users.**

Build step 1 ("prove the pipe"), slice 1 of 4, is merged: a pageview from a real page lands on
the Redis queue. There is no worker, no database, no login, and no dashboard yet.

> **Do not point an internet-facing host at this yet.** `/api/e` is public, unauthenticated,
> and has no rate limit or origin check — those land in slice 2. Details in
> [`specs/004-buffered-ingest/summary.md`](specs/004-buffered-ingest/summary.md).

Where each piece sits in the plan: the build order table in
[`docs/adr/README.md`](docs/adr/README.md).

---

## Stack

Bun · Turborepo · Next.js · TypeScript · Zod · ioredis · Biome. Postgres and hosting are
decided but not yet built against.

The approved menu, including what is still undecided: [`tech-stack.yaml`](tech-stack.yaml).
Anything not on it needs an ADR before it gets installed.

---

## Running it

```bash
bun install
cp apps/web/.env.example apps/web/.env   # fill in REDIS_URL, DAILY_SALT, SITE_ID, EXPECTED_ORIGIN
bun run dev
```

You need a Redis reachable at `REDIS_URL`. Nothing else is required yet.

To see the pipe work end to end: load a page carrying
`<script src="/s.js" data-site-id="..." defer></script>`, expect `POST /api/e` → 204 with an
empty body, then check `LLEN enumerator:ingest:queue` goes up by one. The queued entry carries
a `visitorHash` and no IP.

Every response from `/api/e` is 204 — valid, malformed, forged, or Redis being down all look
identical from outside. That is deliberate
([ADR-004](docs/adr/004-buffered-ingest-via-redis.md)), so a 204 is not proof of success.

```bash
bun run test        # bun:test, per workspace, via turbo
bun run typecheck
bun run lint
bun run docs:check  # fails if generated doc blocks have drifted
```

---

## Where things are written down

| Read | For |
|---|---|
| [CONTEXT.md](CONTEXT.md) | The problem, who it is for, domain language, boundaries |
| [CLAUDE.md](CLAUDE.md) | Entry point for agents — an index of rules and conventions |
| [docs/system-design.md](docs/system-design.md) | How the whole system is meant to fit together |
| [docs/adr/](docs/adr/) | Why each choice was made, and the build order |
| [SPEC-WORKFLOW.md](SPEC-WORKFLOW.md) | How a feature goes from decision to merged code |
| [specs/](specs/) | Active feature specs, slice by slice |

Folder structure is not documented here on purpose — read the directory. A tree copied into
prose is stale the day someone adds a folder.

---

## Conventions worth knowing before you touch anything

- **No cookies, no IPs, no personal data stored.** The IP is an input to the visitor hash and
  is discarded immediately. If a change would store one, the legal position changes and it
  needs a deliberate review, not a quiet commit.
- **ADRs are append-only.** A decision that changes gets a new ADR superseding the old one.
- **Feature work happens on `feat/{name}`, one slice per PR**, capped at 5–7 files and 500
  lines. Never on `main`.
- **Tests are append-only during a slice** and are enforced by a hook, not by good intentions.

The full set lives in [`.claude/rules/`](.claude/rules/), loaded on demand rather than read
all at once.
