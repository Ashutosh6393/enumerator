# CONTEXT.md — Enumerator

What we're building and why. Read this first in any session.

This file answers *what problem exists and for whom*. It does not describe folder
structure, file names, or APIs — those live in the code and go stale here.

---

## In one sentence

A privacy-first web analytics product: a site owner registers a site they own, pastes in one
script tag, and gets a dashboard of how people actually use that site — with no cookies and
no consent banner.

## The problem

A site owner who wants to know how their site is used has two realistic options today, and
both are bad.

**Google Analytics** is free and answers the questions, but it sets cookies, which in the EU
and in India means a consent banner, a consent management system, and stored proof of
consent. The banner is work to build and it *reduces* the data, because visitors who decline
become invisible. The interface is also built for marketing teams running funnels and
cohorts, not for someone who wants to know which pages people read and for how long.

**The privacy-first alternatives** (Plausible, Fathom) solve the cookie problem but are paid
per month from the first site, which is a real barrier for someone with a side project, a
portfolio, or a small business site.

Underneath both sits a problem the owner cannot see: **the time-on-page numbers in most
tools are wrong.** Tools that measure duration by subtracting one pageview timestamp from
the next have no way to time the *last* page of a visit — so every single-page visit records
zero seconds, no matter how long the person actually read. The headline number is
systematically biased downward and nothing on the screen says so.

## Who uses it

| User | What they're trying to do | What they care about |
|---|---|---|
| Site owner (side project, portfolio, small business) | Find out which pages people actually read, where they came from, and whether anyone stays | Trust in the numbers; not having to run a consent banner; being set up in minutes |
| Their site's visitors | Nothing — they never interact with us | Not being tracked, and never seeing a banner because of us |
| The developer building it (solo) | Ship something real, and have it demonstrate how a production data pipeline is built | That the design is the same shape as a large system, so parts can be swapped as it grows |

The second row is unusual for a "users" table and it belongs there. Visitors are the people
whose data we handle and the people we make promises about, and they have no say in it.
Every decision that touches what we store is made on their behalf.

## What success looks like

1. A site owner registers a site and is collecting data **within five minutes**.
2. The numbers are correct — and where they are estimates, they are **labelled** as
   estimates rather than presented as fact.
3. **No cookies, no personal data stored, no consent banner needed** — and that claim is
   literally true, not marketing.
4. The system keeps working when one site suddenly gets a lot of traffic.
5. A one-page visit shows a **real duration**, not zero. This is the specific thing most
   tools get wrong, and getting it right is the point.

**The honest bar underneath all of it:** the product is worthless until a real site installs
the script. The hardest problem in this project is distribution, not engineering. No amount
of pipeline work substitutes for one real site sending real events.

---

## Domain language

The vocabulary of this project. Use these exact terms in code, tests, commits, and
conversation. If you find yourself inventing a synonym, use the term here instead — or
propose adding one.

| Term | Means | Does **not** mean |
|---|---|---|
| **Site** | A website someone registered and controls, that has our script installed | Any URL. We cannot analyse a site we are not installed on |
| **Site ID** | The short public identifier in the script tag, used to attribute events | A secret or a credential. It is visible in page source and grants no authority |
| **Visitor** | One person on one site, on one day | A person tracked over time. Identity resets daily, by design |
| **Visitor hash** | The short string standing in for a visitor, rebuilt daily from a rotating salt | A user ID, a device ID, or anything stable across days |
| **Event** | One message from the script to our server | A pageview specifically. There are three kinds — see below |
| **Pageview** | One page opening. An event type | A visit. Three pages in one visit is three pageviews, one session |
| **Ping** | A "still here" event sent every 15s while the tab is visible. An event type | A health check or a heartbeat between our own services |
| **Unload** | The final event sent as the tab hides or closes. An event type | A guaranteed signal. Browsers may not deliver it |
| **Session** | One continuous visit — all events from one visitor with no gap over 30 minutes | Anything the browser sends us. Sessions are reconstructed server-side, afterwards |
| **Bounce** | A session with exactly one pageview | A short visit. A ten-minute single-page read is still a bounce |
| **Raw event** | An event exactly as it arrived, stored unchanged, append-only | The permanent record. Raw events are deleted after 60 days |
| **Rollup** | A pre-calculated summary row, e.g. site X / 12 June / `/pricing` / 431 views | A cache. It is the permanent record, kept forever |
| **Ingest** | The part of the system that receives events from browsers | Storing them. Ingest hands off to a buffer and returns |
| **Buffer** | The holding area between receiving an event and storing it | A queue of jobs. Events are not jobs — no retries per item, no results |
| **Worker** | A background process not answering web requests | A web server. Workers have no HTTP surface |
| **Daily salt** | The rotating secret that makes the visitor hash unlinkable across days | A password or an API key. It never leaves the server and is never exported |
| **Returning visitor** | A visitor hash seen earlier **the same day** | Someone who came back last week. We cannot know that, deliberately |

Ambiguous domain terms are the most common cause of an agent building the wrong thing
correctly. Add to this table whenever a misunderstanding surfaces.

The three rows to reread before writing any metric code are **Bounce**, **Rollup**, and
**Returning visitor** — each has a near-miss meaning that produces a plausible, wrong number.

---

## Boundaries

### We are building

- Script-based collection from sites the owner controls
- Cookieless visitor identification that needs no consent banner
- Server-side session reconstruction, with real durations for single-page visits
- Page views, bounce rate, time on site, entry/exit pages, referrers, and
  country/device/browser breakdowns
- A dashboard combining historical summaries with today's live numbers, plus a
  "visitors right now" count

### We are explicitly not building

- **Analytics for sites the user does not own** — impossible. Behavioural data exists only
  in the visitor's browser; there is nothing to fetch. This was the original idea and it
  does not work at any budget.
- **Share counts** — unmeasurable. Nothing on the web signals that a link was shared. A tile
  showing this would imply a capability we do not have.
- **Cohort retention** ("of the people who visited on day one, how many came back on day
  seven") — needs identity stable across days, which we destroy on purpose.
- **Custom events and goals** — deferred, not rejected. The mechanism is designed and costs
  about a day to add.
- **Funnels, A/B testing, session replay, heatmaps, e-commerce revenue** — a different
  product with different privacy implications.
- **Being invisible to ad blockers** — some visitors will be blocked from reporting. We
  accept an undercount and document it.
- **Teams, roles, multiple users per site** — waiting for someone to ask.

The second list matters more than the first. It is what stops scope creep from looking like
initiative — and here, four of those items were explicitly requested at some point and
declined for reasons that are written down.

---

## Constraints

| Constraint | Detail |
|---|---|
| Users / scale | None yet. Comfortable to ~100k pageviews/day/site; ~1M/day is where the current design stops being appropriate |
| Compliance / data residency | GDPR and India's DPDP Act both apply directly. The no-cookie, no-personal-data position is what removes the consent obligation — it is load-bearing, not a feature |
| Budget | Solo, unfunded. No data licensing, no per-seat services. Infra must fit free or near-free tiers |
| Deadlines | None real |
| Team | One developer, part time, self-reviewed. Nobody else will catch a mistake |

**The compliance row constrains the code directly.** If any feature ever stores an IP
address, a cookie, a device ID, or a full URL with its query string, the legal position
changes and it needs a deliberate review — not a quiet addition.

**The team row is why the conventions in this repo exist.** With no second reviewer, the
tests and the written decisions are the only things standing between a mistake and
production.

---

## External systems

Things we depend on that we do not control.

| System | Used for | If it goes down |
|---|---|---|
| Postgres host (Neon) | All persistent data | Ingest keeps accepting and buffering; dashboard is down; the worker retries and the queue grows |
| Redis | Event buffer, rate limit counters, realtime visitor set | **The one true data-loss window.** Events arriving during the outage are lost. Ingest still returns 204 so customer sites are never affected |
| Customers' websites | Where our script runs | Script removed or site down means data simply stops. We find out from the absence |
| Visitors' ad blockers | — | Permanent partial undercount, invisible to us. Accepted and documented |
| `crawler-user-agents` list | Bot identification | Stale list degrades bot detection gradually. Because bots are flagged rather than dropped, a correction is a backfill, not a loss |
| IP-to-country database | Country breakdown | Country reporting degrades; nothing else is affected |

Hosting and deploy target are not chosen yet — see `tech-stack.yaml`.

---

## Current state

- **Stage:** prototype — pre-implementation
- **Live:** not yet
- **Users:** none yet
- **Where things stand:** the system design is written (`docs/system-design.md`) and its
  decisions are recorded as ADRs 001–013. No application code exists yet.

---

## Decisions

Architectural decisions are **not** recorded here. They live in [`docs/adr/`](docs/adr/).
This file describes the problem; ADRs record what we chose to do about it.

For the order those ADRs get built in, see the build order in
[`docs/adr/README.md`](docs/adr/README.md).
