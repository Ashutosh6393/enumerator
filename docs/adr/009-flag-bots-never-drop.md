# ADR-009: Detect bots with a user-agent list and basic signals, and flag them rather than drop them

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §6.9

## Context

A large share of raw web traffic is not people. Search crawlers, uptime monitors, security
scanners, scrapers, and link-preview fetchers — every time someone pastes a URL into Slack or
WhatsApp, something fetches that page — all look like visits. Counted naively they inflate
pageviews, invent visitors, and wreck bounce rate.

**Our first line of defence is free.** Because we count with JavaScript in the browser rather
than by reading server logs ([ADR-001](001-own-site-only-analytics.md)), anything that does
not run JavaScript never reaches us at all. Most simple crawlers and every link-preview
fetcher fall into that category. This is a genuine advantage of the script approach, and it
is why script-based tools report lower numbers than server log analysis.

What still gets through: headless browsers — real browser engines driven by a program, which
do run JavaScript.

## Alternatives

### How hard do we try to detect them?

| Option | Catches | Cost |
|---|---|---|
| Nothing | Baseline. Headless bots counted as people. | Free |
| User agent list | Bots that identify themselves, via the public `crawler-user-agents` list of a few hundred patterns | An hour, plus occasional list updates |
| Simple browser checks | Automated browsers exposing `navigator.webdriver`, or reporting impossible screen sizes | An hour |
| Behavioural detection | Almost everything | An entire industry — mouse movement analysis, request rate patterns, network fingerprinting, ML models. Not happening. |

### Do we drop bot events or store and flag them?

1. **Drop them** — smaller tables, nothing to filter later.
2. **Store with a flag and exclude at read time** — costs storage and a filter on every query.

## Decision

**User agent list plus simple browser checks**, accepting that some sophisticated bots are
counted as people. Behavioural detection is not a proportionate investment for a solo project.

**Flag, never drop.** Bot events are stored with a flag set, and flagged rows are excluded when
building rollups.

The reasoning for flagging is asymmetric risk. If we dropped events and later discovered our
bot list had a false positive silently deleting a real customer's mobile traffic, that data
would be gone forever. Flagged data can be reclassified and the rollups rebuilt. This is the
same principle as keeping raw events alongside summaries in
[ADR-006](006-rollups-with-retained-raw-events.md): **never destroy the original, filter at
the point of use.**

## Tradeoffs

- **Some bots are counted as visitors.** Headless browsers that do not announce themselves and
  do not trip the basic signals will appear in the numbers. Accepted.
- **Storage and query cost for data we never show.** Every rollup query carries a bot filter,
  and the raw table holds rows that will never appear in a chart.
- **A maintained list is a maintenance obligation.** The `crawler-user-agents` list needs
  periodic updating, and nothing will remind us.

## Consequences

- **Every metric excludes flagged rows.** This is not optional and not per-query judgement —
  a single missed filter makes one number disagree with the others, which is worse than being
  wrong consistently.
- Sessions inherit the flag from their events, so bots can be excluded from every summary at
  the session level rather than event by event.
- Because rollups are re-runnable ([ADR-006](006-rollups-with-retained-raw-events.md)), a bot
  list correction is a backfill rather than a data loss. That property is what makes flagging
  worth its cost.
- The bot check runs in the thin ingest route
  ([ADR-005](005-single-app-thin-ingest-route.md)), so it must stay cheap — a pattern match
  against an in-memory list, nothing more.
- Ad blockers cause an undercount in the other direction, invisible to us and unrelated to
  bots. Document both so customers understand why our numbers differ from other tools'.

## Testing seams

- User-agent classification is a pure function — unit test against known crawler strings and
  known real browsers. The false-positive cases matter more than the true positives.
- One integration-level assertion: a flagged event lands in the raw table and does **not**
  appear in the resulting rollup.

## Out of scope

Behavioural bot detection of any kind.
