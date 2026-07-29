// Growing in-process delay for a drain() cycle that failed to reach
// Postgres (task 17, T-22, ADR-016). The failure count is kept by the
// caller (index.ts's loop) in memory only — ADR-016 rejected persisting it
// to Redis or Postgres, since that would give the worker state it does not
// otherwise need.
//
// Exponential from a 1s base, capped at 60s: growth means a prolonged
// outage backs off instead of hammering Postgres every second, and the cap
// exists because a persistent Fly Machine (ADR-016) that waits longer and
// longer never exits — it would just go quiet for hours while the queue
// grows unbounded, indistinguishable from a stopped worker except nothing
// restarts it. No jitter: there is one worker, so there is nothing to
// thunder.
const BASE_DELAY_MS = 1_000;
const CEILING_MS = 60_000;

export function retryDelayMs(consecutiveFailures: number): number {
  return Math.min(BASE_DELAY_MS * 2 ** (consecutiveFailures - 1), CEILING_MS);
}
