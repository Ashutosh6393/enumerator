# ADR-008: Attribute events with a public site ID, defended by origin checking and rate limits

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.7, §9.2, §11.4

## Context

The tracking script is the same file for every customer. Two questions follow: how does an
event get attributed to the right dashboard, and what stops someone sending fake events into
a competitor's dashboard?

Attribution is straightforward. On registering a site we generate a short public ID, and the
customer installs a script tag carrying it:

```html
<script defer src="https://ourapp.com/s.js" data-site="a1b2c3d4"></script>
```

The script reads that attribute and includes it in every event.

**The problem is that the ID is visible in the page source to anyone who looks.** It has to
be, because it lives in the browser. There is no way to put a secret in client-side
JavaScript — anyone can read the JavaScript. So anyone can copy a site ID and send our server
a million fake pageviews, ruining that dashboard.

## Alternatives

| Option | Effect |
|---|---|
| Secret key embedded in the script | Does not work. Nothing in the browser is secret. |
| Check the `Origin` header | The browser attaches the page's domain; we compare it to the registered domain and reject mismatches. Stops casual abuse. Can be faked by someone sending requests directly rather than through a browser. |
| Rate limit per site and per IP | Caps the damage anyone can do, whether or not they fake the origin. |
| Signed requests from the customer's server | Only possible if the customer runs server-side code, which breaks the "paste one line" promise. |

## Decision

**A public site ID, one shared script file, origin checking against the registered domain,
and rate limiting per site ID and per IP.**

The domain is stored without protocol or `www` and compared after normalising both sides.

Ingest validation runs cheapest checks first, so abuse costs us as little as possible: body
size cap before parsing, then shape validation, then site lookup from the in-memory cache,
then the origin check, then rate limiting, then the bot check, then hashing. The route always
returns 204 regardless of outcome — see [ADR-004](004-buffered-ingest-via-redis.md).

We chose this because the alternatives that would actually stop a determined attacker either
do not work (browser secrets) or break the product's central promise (server-side signing).

## Tradeoffs

**We gave up protection against a determined, targeted attacker.** Someone who wants to poison
one specific dashboard and knows how HTTP works can forge the `Origin` header and get through.
Rate limits cap the volume, not the fact of it.

This is equally true of Google Analytics and Plausible. Nobody has solved browser-side
attribution, and it is not worth trying to solve here.

## Consequences

- **The site ID is public and must never be treated as a secret** anywhere in the codebase —
  not in logs, not in access decisions, not as a bearer of authority. Ownership checks go
  through the user's session ([ADR-011](011-better-auth-tenant-isolation.md)), never through
  possession of a site ID.
- **Rate limiting is done in Redis**, which this ADR moves from `undecided` to decided in
  `tech-stack.yaml` (version 2 → 3). Redis is already approved and already on the ingest path,
  so this adds no dependency and no second store. Counters are limited **per site ID and per
  IP** — a per-site limit alone caps nothing, because the site ID is public and forgeable.
  Checks run before hashing or enqueueing so abuse costs us the least, and a limited request
  still returns 204 per [ADR-004](004-buffered-ingest-via-redis.md).
- Origin checking means events from a site whose registered domain is wrong or stale are
  silently dropped. Registration must make the expected domain obvious, or this becomes a
  support burden that looks like "the script doesn't work".
- Strict shape validation with unknown fields dropped, so the endpoint cannot be used as free
  storage.

## The ad blocker trap

Ad blockers match on file name and path. A script called `analytics.js` posting to `/track`
will be blocked for a noticeable share of visitors. **Name the script and its endpoint
neutrally.** This is a naming decision with real consequences, and it is easy to get wrong by
being descriptive.

The real fix — letting the customer serve the script from their own domain — is what large
tools offer and is deferred, because it needs per-customer DNS or proxy instructions. We
accept an undercount and should document it so customers are not surprised by the gap against
other tools.

## Testing seams

- Domain normalisation and comparison is a pure function — unit test it with `www`, protocol,
  subdomain, and port variations.
- The rejection path is testable at the route: a mismatched origin must still return 204 and
  must not enqueue.

## Out of scope

Serving the script from the customer's own domain. Blocking sophisticated forged-origin
traffic.
