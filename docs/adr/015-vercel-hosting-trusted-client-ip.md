# ADR-015: Vercel as the deploy target, and the trusted client IP

- **Date:** 2026-07-28
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `specs/004-buffered-ingest/design.md` reopened question, raised during slice 1

## Context

[ADR-002](002-cookieless-daily-visitor-hash.md) makes the visitor's IP an input to the daily
hash. [ADR-008](008-public-site-id-origin-check.md) adds a per-IP rate limit on the ingest
route. Neither says **where the route reads that IP from**, and the ingest route was built
before anyone noticed.

Slice 1 read the first hop of `x-forwarded-for`, because nothing better existed. That header is
appended to, not overwritten, so with no proxy in front the first entry is whatever the caller
typed. Two consequences, the second one blocking:

1. The visitor hash changes with the spoofed value, so unique-visitor counts can be inflated.
2. **The per-IP rate limit (task 9, T-15) can be bypassed** by rotating the header between
   requests. A limiter keyed on a value the attacker controls is not a limiter, and T-15 would
   have passed while the property it names was false.

This could not be deferred, because the limit lands in slice 2. It also could not be answered in
isolation: a header is trustworthy only if something between the attacker and the application
**overwrites** it, and what does that overwriting is the host. `hosting / deploy target` was
`undecided` in `tech-stack.yaml`, so the IP question was really the hosting question wearing a
different hat.

## Alternatives

1. **Defer the per-IP limit** — ship slice 2 with site-ID-only rate limiting, drop T-15, revisit
   when hosting is real. Honest, and cheap, but it leaves ADR-008 half-implemented and leaves the
   visitor-hash inflation unaddressed indefinitely.
2. **Vercel, reading `x-forwarded-for`** — the platform overwrites the header at its edge and
   documents that it does so specifically to prevent spoofing. One deploy target, no dependency,
   no configuration to get wrong.
3. **Cloudflare in front, reading `CF-Connecting-IP`** — also unforgeable, but only if the origin
   additionally refuses connections from outside Cloudflare's ranges. That is a second control
   living somewhere other than the code, and if it is ever misconfigured the header silently
   becomes forgeable again with nothing failing.
4. **Trusted-proxy-count rule** — terminate TLS ourselves and read the Nth entry from the *right*
   of `x-forwarded-for`. Host-independent, but a wrong `N` reintroduces the exact bug with no
   test that can catch it, because a spoofed IP and a real one are the same shape.

## Decision

**Deploy on Vercel, and read the client IP from `x-forwarded-for` through one accessor.**

Vercel's [request headers documentation](https://vercel.com/docs/headers/request-headers) states
that it overwrites `x-forwarded-for` and does not forward external IPs, expressly to prevent IP
spoofing. That makes the header a platform guarantee rather than a client claim, which is the
only property this decision needed.

Note that **`x-vercel-forwarded-for` is the wrong header for this purpose**, despite the name
suggesting otherwise. The same documentation describes it as identical to `x-forwarded-for` but
*not* overwritten when a proxy sits on top of Vercel — that is, it preserves upstream values.
It exists for callers who run their own proxy and need what that proxy saw. We do not, and
reading it would reintroduce the forgeable path this ADR closes.

Alternative 4 was rejected on testability: its failure mode is silent and no assertion
distinguishes it from success. Alternative 3 was rejected for splitting one security property
across the code and an external firewall rule. Alternative 1 remains the correct fallback if
Vercel is ever abandoned before a replacement guarantee exists.

## Tradeoffs

**A correctness property of the analytics data now depends on a specific host.** Unique-visitor
counts and the rate limit are both only as trustworthy as the deployment. Moving off Vercel is no
longer purely an operational change — it invalidates a security assumption, and this ADR must be
superseded rather than the accessor quietly edited.

**Vercel Enterprise can buy a "trusted proxy" add-on that re-enables a caller-supplied
`X-Forwarded-For`.** Enabling it would silently undo this decision. It is not on the current
plan, and it must not be enabled without superseding this ADR.

We are also picking a deploy target earlier than the build order strictly required, on the
strength of one ingest detail. That is accepted: the alternative was shipping a rate limit that
only looked like one.

## Consequences

- `tech-stack.yaml` gains a `deployment` section naming Vercel, and drops
  `hosting / deploy target` from `undecided` (version 4 → 5).
- **One accessor, `apps/web/src/server/lib/client-ip.ts`**, with the trust assumption written
  beside it. Nothing else reads an IP header directly, so the assumption has exactly one place to
  be reviewed and one place to change.
- The ingest route keeps the value it already reads. This ADR does not change the runtime
  behaviour of slice 1 — it establishes why that behaviour is correct, and confines it.
- **Task 9's per-IP rate limit is unblocked**, and T-15 now tests a real property.
- The IP remains an input and never an output ([ADR-002](002-cookieless-daily-visitor-hash.md)).
  Naming a trusted source does not make it storable: no IP column, no IP in logs, no IP in the
  Redis payload.
- Country resolution (build step 6) can likely use `x-vercel-ip-country` and skip the IP-to-country
  database left open in `design.md`. Not decided here.

## Testing seams

The accessor is a pure function of a `Headers` object, so it is unit-testable without a request.

**The guarantee itself is not testable from inside the application.** No local test can prove
Vercel overwrites the header, because in a test we are the one setting it. That is a platform
property, verified by reading the vendor's documentation and recorded here — which is precisely
why it belongs in an ADR rather than a comment. What tests *can* cover is that one accessor is
the only reader, which [ADR-005](005-single-app-thin-ingest-route.md)'s import check (T-17)
enforces structurally.
