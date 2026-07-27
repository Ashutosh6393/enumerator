# ADR-011: Use Better Auth with our own Postgres, and enforce tenant isolation through one resolver

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.11, §8.1, §11.3

## Context

Login means password hashing, session tokens, password reset emails, token expiry, protection
against timing attacks and session fixation, and a legal duty to keep credentials safe. None of
it has anything to do with analytics. It is the same in every product, and it is one of the
easiest places to introduce a security hole by accident.

The deciding constraint here was where the learning budget goes. This project exists partly to
demonstrate how a production data pipeline is put together. Building auth demonstrates nothing
to a reader that a working pipeline does not demonstrate better, and it adds risk in the area
with the worst consequences for getting it wrong.

## Alternatives

1. **Build it ourselves** — learn how auth works internally, no dependency. Costs days of work
   on a solved problem, in the highest-consequence area of the codebase.
2. **A hosted service (Clerk, Auth0)** — fastest, and someone else's problem. But users live in
   someone else's system, split from our own data model, so joining a site to its owner stops
   being one query. Plus a monthly cost.
3. **A library with our own database (Better Auth, Auth.js)** — days become an afternoon, and
   users and sessions live in our Postgres next to everything else. Costs a dependency to keep
   updated.

## Decision

**Better Auth, with users and sessions in our own Postgres.** It is already the approved tool in
`tech-stack.yaml`, so this records the reasoning rather than adding a dependency.

Alternative 3 beat alternative 2 because keeping user tables in our own database means the data
model stays whole — a site joins to its owner in one query, and cascading a user deletion through
their sites and data is a foreign key rather than a cross-system orchestration. It beat
alternative 1 on risk and on where the effort is worth spending.

Better Auth owns its tables. We do not write to them directly and we do not hand-roll session
management, password hashing, or JWT signing. Route protection lives in middleware, not in
per-controller checks.

### The attached requirement: tenant isolation

This is not a separable concern, which is why it is in this ADR rather than its own. Knowing
*who* someone is does not establish *what they may touch*. **One query that forgets an ownership
filter shows customer A customer B's traffic — the single worst bug this product can have.**

The rule: **no query takes a site ID from the request and uses it directly.** It goes through one
shared resolver that maps (authenticated user, site ID) to an internal site record, and
everything downstream uses that record. No stats endpoint queries the sites table itself.

Two defences, and both are worth having:

1. The single shared resolver every stats endpoint must call.
2. **Postgres row level security as a backstop**, so a query with a missing filter returns
   nothing rather than everything.

Defence 1 is the design; defence 2 is what catches the day someone forgets defence 1.

**Unauthorised access returns 404, not 403**, so the endpoint does not confirm the existence of
other people's sites.

## Tradeoffs

- **A dependency in the most security-sensitive part of the system.** Better Auth's release cadence
  and vulnerability handling are now our concern, and updating it is not optional maintenance.
- **We learn less about how auth works internally.** Accepted deliberately — that was never the
  point of this project.
- **Row level security costs something.** It adds policy configuration to maintain and a layer of
  indirection when debugging "why did this query return nothing". Worth it for the failure it
  prevents.
- The 404-instead-of-403 choice makes legitimate debugging slightly harder — a genuine
  permissions problem and a genuine typo look identical to the user.

## Consequences

- **Deleting a user must cascade to their sites and their analytics data.** Required for data
  deletion requests, and it needs to actually be tested rather than assumed from the schema.
- Every stats endpoint follows one internal pattern: resolve the site through the shared
  resolver first, then query. An endpoint that does not is a review failure, not a style
  preference.
- The site record carries a timezone, which is what day boundaries are computed in for every
  rollup ([ADR-006](006-rollups-with-retained-raw-events.md)) and every dashboard range
  ([ADR-013](013-hybrid-read-path-freshness.md)). Getting this wrong produces charts where
  traffic appears to shift by several hours.
- The public site ID from [ADR-008](008-public-site-id-origin-check.md) grants **no** authority.
  Possession of it is not evidence of anything, and no code path may treat it as such.
- The ingest route is outside all of this — it is unauthenticated by design and never touches
  these tables ([ADR-005](005-single-app-thin-ingest-route.md)).

## Testing seams

**Isolation is tested deliberately, not incidentally.** Create two accounts, and assert that
account A requesting account B's site ID gets a 404 — from every stats endpoint, not just one.
This is the test that must exist before the dashboard ships.

A second test worth having: disable the resolver's filter in a test harness and confirm row level
security still returns nothing. That is the only way to know the backstop is actually armed.

## Proposed slices

1. Better Auth wiring, sign-up and sign-in.
2. Site registration, public ID generation, timezone.
3. The shared ownership resolver and the two-account isolation test.
4. Row level security policies.
