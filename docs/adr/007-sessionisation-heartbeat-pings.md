# ADR-007: Reconstruct sessions server-side on a 30-minute gap, and measure time with heartbeat pings

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.6, §9.1, §9.4

## Context

This is the conceptual centre of the system. Three headline metrics depend on getting it
right, and [ADR-006](006-rollups-with-retained-raw-events.md) already established that
rollups read sessions rather than events.

The browser sends one message per page opening. But bounce rate needs to know how many pages
were in a visit, and average time on site needs to know how long the visit lasted. Neither is
a property of a single message. Both are properties of a *visit*, which is something we have
to reconstruct on the server.

Two sub-questions had to be answered.

## Alternatives

### Where does one visit end and the next begin?

There is no signal for "the visitor has left" — browsers do not reliably tell you. Every
analytics system in existence therefore uses an inactivity timeout, and the industry standard
is 30 minutes, inherited from Google Analytics. There is no deeper reason for it than
convention.

1. **30-minute gap** — matches everyone else, so our numbers are comparable to theirs.
2. **Some other N** — no better justification available, and breaks comparability.

### How do we measure how long someone was on a page?

1. **Subtract timestamps** — page A opened at 10:00:00, page B at 10:00:40, so 40 seconds on
   A. Simple, needs no extra events. **The flaw is severe:** the last page of every visit has
   no following pageview to subtract from, so its duration is unknown and recorded as zero.
   Which means every bounce — by definition a one-page visit — records **zero seconds**, even
   if the person read for ten minutes, and every visit's final page contributes nothing to
   time on site. Both headline time metrics would be systematically wrong and biased
   downward. This is the well-known reason older Google Analytics time-on-site figures were
   unreliable.
2. **Heartbeat pings** — while the page is open the script sends a "still here" message every
   15 seconds, plus a final message when the tab is hidden or closed. The last page now has
   data and a one-page visit has a real duration. Costs roughly 8–10× the event volume, and a
   more complicated script.

## Decision

**A 30-minute inactivity gap ends a session**, and **time is measured with heartbeat pings**
every 15 seconds while the tab is visible, plus a final `unload` on tab-hide sent with
`navigator.sendBeacon`.

Pings beat timestamp subtraction because alternative 1 means knowingly shipping two broken
numbers. The 8–10× volume increase is nothing at our scale, and the buffered ingest in
[ADR-004](004-buffered-ingest-via-redis.md) exists precisely so extra volume is cheap.

Two details that are decisions, not implementation:

- **Pings stop when the tab is hidden.** Without listening to `visibilitychange`, a forgotten
  background tab reports hours of "reading time" and ruins the average.
- **The final message uses `sendBeacon`.** A normal request made while a page is closing is
  usually cancelled by the browser; `sendBeacon` exists specifically to deliver a small
  message during unload.

Sessions are built by a job running every ten minutes over a window that **slightly overlaps
the previous run**, combined with upserts. Events arrive late and out of order — `sendBeacon`
messages especially — and the overlap means a late event extends its session rather than being
dropped or creating a phantom second session. A session that may still receive events is
marked open and closed once 30 minutes have passed with no activity, so an in-progress visit
is extended on the next run rather than duplicated.

## Tradeoffs

- **A heavier script and 8–10× the events.** Accepted; see above.
- **Sessions cannot cross midnight**, because the visitor hash rotates
  ([ADR-002](002-cookieless-daily-visitor-hash.md)). A visit starting at 23:50 is recorded as
  two sessions. The two-day salt window in ADR-002 is the partial fix and applies only to this
  case.
- **Session latency is up to ten minutes.** Sessions, and therefore bounce rate and time on
  site, are not available in real time. [ADR-013](013-hybrid-read-path-freshness.md) covers
  what the dashboard shows in the meantime.
- Storing `is_bounce` rather than computing it on read is a small denormalisation, taken
  because "pageview count equals one" is cheap now and expensive across millions of rows later.

## Consequences

- **The tracking script must handle single-page-app navigation.** On a React or Next.js site a
  link click does not reload the page — it changes the URL via the History API and swaps
  content. A naive script sees one page load for an entire session and reports one pageview no
  matter how many pages were viewed, making per-page views silently wrong on exactly the kind
  of modern site we target. The script must patch `pushState` and `replaceState`, listen for
  `popstate`, and emit a pageview when the path changes. This is the most likely source of a
  quiet correctness bug in the whole product.
- The script must never throw into a customer's console and must stay under ~2 KB compressed.
- Raw events carry a nullable session reference filled in afterwards, because the browser
  cannot know a session ID that is derived on the server.
- "Returning" means this visitor hash already has an earlier session **today** — all the daily
  hash can honestly support.
- If the session builder fails, sessions and rollups go stale but today's live numbers still
  work; recovery is re-running it over a date range.

## Testing seams

- **Session building is a pure function over an ordered event list** — that is the right seam,
  and it is testable without a database. Feed it events and assert the session boundaries.
- The cases worth explicit tests: a bounce whose duration is **not zero** (that is the entire
  reason pings exist), a visit spanning the 30-minute gap, a late-arriving `sendBeacon` landing
  in the overlap window, and a session extended rather than duplicated across two runs.
- SPA navigation needs a real browser test on a client-routed page — asserting that clicking
  between pages produces separate pageviews. Unit tests will not catch this one.

## Proposed slices

1. Script: pageview, pings, visibility handling, `sendBeacon`.
2. Script: SPA navigation via History API patching.
3. Session builder: grouping, the 30-minute rule, durations.
4. Session builder: overlap window, open-session extension, upserts.

## Open question carried forward

**The 15-second ping interval is a guess** (§17.2). Shorter is more accurate and noisier;
longer is cheaper and blunter. An alternative is decaying intervals — 15s, then 30s, then 60s,
then every minute — on the basis that precision matters less the longer someone stays. Revisit
once there is real data on session lengths.
