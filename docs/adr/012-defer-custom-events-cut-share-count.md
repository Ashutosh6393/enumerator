# ADR-012: Defer custom events to a later version, and cut share count entirely

- **Date:** 2026-07-27
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.8, §14

## Context

The original requirements asked for "actions" and "share count". Both need explaining, because
they are different in kind from every other metric on the list.

**Everything else is automatic.** Page views, bounce rate, time on site, new versus returning —
the script works all of these out on its own, because it knows a page was opened and how long the
tab stayed visible.

**"Actions" is not automatic.** The script has no idea what counts as an action on someone's
site. A signup, a video play, an add to cart, a filter applied. These are specific to each
business and invisible to a generic script. The only way to capture them is to hand the site
owner a function to call at the moment the thing happens:

```js
ourapp.track('signup')
ourapp.track('add_to_cart', { plan: 'pro' })
```

So "actions" is not a number that appears — it is a **feature we build** (a tracking function,
an event name column, a dashboard panel), and each customer only sees data for actions they have
gone and instrumented themselves. This is how Google Analytics events, Plausible goals, and
PostHog captures all work.

**"Share count" cannot be measured at all.** There is no signal on the web that says "someone
shared this link". When a visitor copies a URL and pastes it into WhatsApp, nothing reaches us.
The browser's Web Share API does not report whether the user completed or cancelled the share.
The only measurable thing is a click on a share button the site owner wired up as a custom
event — which counts *intent to share*, not shares. On a site with no share button the number is
permanently zero and unknowable.

## Alternatives

1. **Build custom events in version one** — completes the original requirement list. But it is
   a feature nobody has asked for yet on a product with no users, and it needs UI work that
   competes with shipping the pipeline.
2. **Defer custom events, keep the design** — the mechanism costs nothing to leave designed and
   unbuilt, because custom events flow through the same ingest, buffer, worker, session, and
   rollup path as everything else, with one extra column. Adding it back is about a day of work,
   mostly UI.
3. **Ship a share count tile anyway** — impossible to do honestly. Any number in that tile is
   either zero or a count of something else.

## Decision

**Cut both from version one, and keep the custom-events design.**

Alternative 2 for actions: the path is already built by everything else, so deferring costs a
column and a panel later, not a redesign.

Alternative 3 is rejected outright for share count. **A tile implies we can measure the thing.**
Shipping one that shows a permanent zero, or a number that silently means something else, damages
trust in every other number on the dashboard — which is the product's only real asset.

**Recommendation for when custom events return:** ship one generic tracking function, present
"actions" as a table of event names and counts, and do **not** add a share count tile at all. Let
share be one custom event among others. Give the panel an empty state explaining how to add
tracking, so a customer who has instrumented nothing sees instructions rather than a
broken-looking zero.

## Tradeoffs

- **The original requirement list is not fully delivered**, and one item on it is being declined
  permanently rather than deferred. That needs saying plainly to whoever asked for it, not
  quietly omitting from the dashboard.
- Deferring means the extra event-name column is designed but unproven. When it lands, the
  assumption that it flows through the existing path unchanged gets tested for the first time.

## Consequences

- **The dashboard has no actions panel and no share tile in version one.** Tile inventory should
  be decided knowing this, alongside the retention constraint from
  [ADR-002](002-cookieless-daily-visitor-hash.md) — between them, three of the originally
  requested numbers are not appearing.
- The event type field must be able to carry a custom event name later without a migration that
  rewrites history. Worth keeping in mind when the raw event schema lands in
  [ADR-010](010-partitioned-raw-events-retention.md), even though nothing uses it yet.
- Funnels and conversion paths are blocked behind this, since they need custom events first.
- **Do not build the tracking function speculatively.** The design is recorded here; that is the
  deliverable. Building it now is exactly the speculative generality
  `.claude/rules/core-principles.md` prohibits.

## Out of scope

Funnels, conversion paths, goals, and any measurement of sharing.
