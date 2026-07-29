# ADR-016: Run the worker as a persistent Fly Machine

- **Date:** 2026-07-30
- **Status:** accepted
- **Deciders:** Ashutosh
- **Source:** `specs/004-buffered-ingest/implementation.md` task 13's deferred decision, raised
  during slice 3 and required before slice 4's task 17

## Context

[ADR-004](004-buffered-ingest-via-redis.md) puts a worker between Redis and Postgres. Slice 3
built it: `apps/worker` is a process that boots, validates its env, and stays alive, and
`drain()` moves up to 100 entries per cycle from the queue list through a processing list into
`raw_events`.

[ADR-015](015-vercel-hosting-trusted-client-ip.md) put the web app on Vercel and noted, without
answering, that **a persistent drain loop does not fit Vercel's request model.** `where the
worker process runs` was left as the last hosting entry in `tech-stack.yaml` → `undecided`.

It cannot be left open any longer, because **slice 4's task 17 is "retry with a growing delay
when Postgres is unreachable" (T-22), and the shape of that retry is decided by the host:**

- A **persistent loop** wants growing in-process backoff. The failure count is a local variable.
- A **cron invocation** wants the invocation to exit and the schedule itself to be the retry. In
  that shape "growing delay" has nowhere to live without persisting a failure count somewhere
  external — which means a Redis key, a table, or a lie in the test.

Task 13 built the persistent-loop shape on the explicit understanding that this would be settled
before task 17. `drain()` is identical either way; only the caller and the retry differ.

There is a second reason this needed a real host. Slice 3 could **not verify the graceful-exit
path at all.** Windows does not let a process intercept SIGTERM, and delivers SIGINT to a handler
only through a real console Ctrl+C. `index.ts`'s shutdown handlers were proved correct only by
emitting the event in-process, with no OS involved — the signal delivery itself was never
exercised.

## Alternatives

1. **Fly Machines, one persistent process** — a long-lived Linux process with ordinary POSIX
   signal semantics. Matches the shape already built. A second host to operate, and a machine
   left running 24/7 costs money while polling an empty queue.
2. **Vercel Cron calling an HTTP route that runs one drain cycle** — no new host, no new
   dashboard, no second place for secrets. But it inverts task 17: the retry becomes the cron
   schedule, so the backoff has to persist a failure count externally. It also puts an HTTP entry
   point on the drain, which has none today, and that endpoint has to be authenticated or it is a
   public button that drains the queue. Worst of all, the schedule floor becomes the ingest-to-row
   latency floor.
3. **Railway or Render as a worker service** — structurally the same answer as Fly, same
   tradeoffs, decided on preference rather than on a property. No reason to prefer one on the
   merits of this decision.
4. **A scheduled GitHub Actions job** — cheapest, and needs no host at all. Rejected on two
   counts: the schedule floor is coarse and unreliable under load, and `CI/CD provider` is itself
   still `undecided` in `tech-stack.yaml`, so this would settle the worker question by quietly
   deciding a larger one.

## Decision

**Run `apps/worker` as a persistent Fly Machine, with no HTTP service and autostop disabled.**

Alternative 2 was the real contender and was rejected on the retry shape. Making the cron schedule
the retry sounds simpler until T-22 has to assert that the delay *grows*, at which point the
failure count needs somewhere durable to live and the worker acquires state it does not otherwise
need. A persistent loop keeps that count in a local variable, which is the smallest thing that can
possibly work.

Three Fly specifics this decision depends on, verified against
[Fly's long-running-tasks blueprint](https://fly.io/docs/blueprints/long-running-tasks/) rather
than assumed:

- **Fly sends `kill_signal` (default `SIGTERM`) to PID 1, then `SIGKILL` after `kill_timeout`
  (default 5 seconds).** `fly machine stop` from the CLI defaults to `SIGINT` instead.
  `index.ts` already handles both, so both paths reach the same shutdown.
- **The entrypoint must be PID 1, or must `exec` into the process.** Launched under a shell
  wrapper that does not `exec`, the signal goes to the shell and the worker never sees it — the
  graceful shutdown built in task 13 would be silently dead with nothing failing.
- **`auto_stop_machines = "off"` with `auto_start_machines = true`** keeps the machine up. Fly's
  autostart is request-driven and the worker serves no requests, so a stopped machine would have
  nothing to wake it.

## Tradeoffs

**A second host, and a second place secrets live.** `DATABASE_URL` and `REDIS_URL` now have to be
set on Fly as well as Vercel. Two dashboards, two deploy paths, and one more thing to get wrong
during an incident. This is the real cost, and it is accepted because the alternative was
reshaping the retry logic to fit a scheduler.

**A machine running 24/7 costs money while doing nothing.** The drain polls, so an empty queue
still burns a cycle. Cron's one genuine advantage is that it costs nothing between invocations.
Accepted at this scale; if it ever matters, the answer is a longer poll interval or a blocking
`BLMOVE`, not a change of host.

**We are picking a worker host on the strength of one retry's shape.** Same criticism ADR-015
accepted for picking a deploy target on the strength of one header. It is the same answer: the
decision was blocking a task either way, and deciding it deliberately beats defaulting into it.

**This decides nothing about where anything else runs.** Not the rollup job (build step 4), not
salt rotation (build step 8). They may well fit here; that is a later ADR, not an implication of
this one.

## Consequences

- `tech-stack.yaml` gains a `deployment.worker` entry naming Fly and drops `where the worker
  process runs` from `undecided` (version 5 → 6). Vercel remains the web target under ADR-015.
- **Task 17 is unblocked, and its shape is fixed: growing in-process backoff.** T-22 asserts the
  delay grows across consecutive failures, with the count held in the loop rather than persisted.
- **`kill_timeout` must be raised above the 5-second default**, because a drain cycle can be
  mid-insert when the signal arrives. This belongs in `fly.toml` with the deploy config, not in
  application code.
- **A SIGKILL mid-cycle is survivable regardless**, and that is by design, not by luck. `drain()`
  inserts before it `LREM`s, so entries killed between the two stay on the processing list.
  Recovering them is task 16 — which is what makes the `kill_timeout` figure an optimisation
  rather than a correctness requirement.
- **The graceful-exit path becomes verifiable for the first time.** Slice 3 could only prove the
  handler logic in isolation. It should be confirmed against a real machine once deployed, and
  until then the `done` on task 13 keeps its recorded caveat.
- **Deployment config is deliberately not built here.** No `fly.toml`, no `Dockerfile`. Slice 4's
  blast radius is `drain.ts` and `health.ts`; adding deploy files to it would widen the slice past
  its stated boundary for no test's sake. They land with whatever slice actually deploys.
- Task 18 exposes queue depth as a logged number, which suits Fly's log stream and needs no HTTP
  listener. If it ever needs scraping instead, that adds a minimal HTTP service to the worker —
  a deliberate change, not a detail.

## Testing seams

**None of this is testable from inside the application, and that is why it is an ADR.** No local
test can prove Fly delivers SIGTERM to PID 1, any more than a test could prove Vercel overwrites
`x-forwarded-for` under ADR-015. In a test we are the one sending the signal.

What *is* testable is the property that made the host choice matter: **T-22 asserts the retry
delay grows on consecutive Postgres failures and that no entry is dropped.** That test runs
against a real test database made unreachable, on any machine, and it passes or fails on the
worker's own logic rather than on the host's behaviour. The host decides which retry shape T-22
is allowed to assert; it does not participate in the assertion.
