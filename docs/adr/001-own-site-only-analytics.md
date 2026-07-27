# ADR-001: Analytics for sites the user owns, not arbitrary URLs

- **Date:** 2026-07-27
- **Status:** proposed
- **Deciders:** Ashutosh
- **Source:** `docs/system-design.md` §4, §6.1

## Context

The original product idea was: a user pastes any website URL and we build them a dashboard
for it. Every other decision in this system depends on whether that is possible, so it had
to be settled first.

It is not possible. A URL tells you where a website lives. It tells you nothing about the
people visiting it. Time on page, return visits, pages per visit — these are *behavioural*
facts that exist only in the visitor's browser at the moment they are browsing. There is no
public endpoint that returns them and no request you can make to a site that reveals them.

That leaves exactly two ways to obtain behavioural data about a site, and the constraints
in play were a solo developer, part time, with no data-licensing budget.

## Alternatives

1. **Analytics for any URL the user pastes** — the more impressive demo and the original
   ask. Fails outright: the data does not exist to fetch. Nothing about the effort budget
   changes this; it is not a hard problem, it is an impossible one.
2. **Buy estimated traffic data** — the SimilarWeb model: license clickstream from ISPs and
   browser extensions, model the gaps. Costs millions, and even then produces a rough
   estimate of total visits, not the per-page breakdown with accurate time-on-page that our
   metric list requires. Wrong output at an unavailable price.
3. **Run code inside the visitor's browser on that site** — requires the site owner to
   install a script, which requires them to own the site. Standard, well understood, and
   buildable by one person.

## Decision

The user registers a site **they control** and installs a one-line script tag. We collect
behaviour from that script.

Alternative 3 beat the others because it is the only one that produces the metrics we
promised, and the only one available at this budget. Alternatives 1 and 2 were not close
calls — they were eliminated on feasibility, not preference.

## Tradeoffs

We gave up the "paste any URL" experience, which was the original idea and the better demo.
There is no version of it that works, so the cost is real but unavoidable.

We also gave up instant gratification for the user. A pasted URL would show a dashboard in
seconds; installing a script means editing your site's HTML and then waiting for traffic.

## Consequences

- **The product is worthless until a real site installs the script.** The hardest problem in
  this project is distribution, not engineering. No amount of pipeline work substitutes for
  one real site sending real events.
- Onboarding must carry its weight: registration through to first event in under five
  minutes, or the install step becomes the place users drop out.
- Every downstream decision assumes we control code running in the visitor's browser. This
  is what makes [ADR-002](002-cookieless-daily-visitor-hash.md) (client-side identity),
  [ADR-007](007-sessionisation-heartbeat-pings.md) (heartbeat pings), and
  [ADR-009](009-flag-bots-never-drop.md) (JavaScript as a bot filter) possible at all.
- Attribution now needs a public site identifier that lives in the customer's page source,
  which creates the trust problem handled in
  [ADR-008](008-public-site-id-origin-check.md).

## Out of scope

Competing with Google Analytics on features. No funnels, cohorts, A/B testing, session
replay, or e-commerce revenue tracking.
