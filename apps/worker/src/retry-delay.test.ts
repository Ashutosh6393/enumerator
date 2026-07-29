import { expect, test } from "bun:test";
import { retryDelayMs } from "./retry-delay";

// T-22 (unit half): task 17 is "growing in-process delay when Postgres is
// unreachable" (ADR-016 — the failure count lives in index.ts's loop, never
// persisted to Redis or Postgres). These tests pin the properties that
// decide the shape, not one hard-coded table of numbers, so the coder is
// free to choose the actual curve.

test("the first failure gets a short delay, not zero", () => {
  const delay = retryDelayMs(1);
  expect(delay).toBeGreaterThan(0);
  // "Short" relative to a worker whose base poll interval (index.ts) is
  // 1000ms — the first retry should not already be deep backoff.
  expect(delay).toBeLessThan(5_000);
});

test("the delay grows as consecutive failures rise", () => {
  const first = retryDelayMs(1);
  const mid = retryDelayMs(5);
  const later = retryDelayMs(20);

  expect(mid).toBeGreaterThan(first);
  expect(later).toBeGreaterThan(mid);
});

test("the delay is bounded by a ceiling instead of growing without limit", () => {
  // An unbounded delay on a persistent Fly Machine (ADR-016) means a worker
  // that never exits but also never checks the queue again in any sane
  // timeframe — indistinguishable from stopped, except nothing signals it.
  // A queue that keeps accepting writes while Postgres is down needs the
  // worker to keep checking in; a one-minute ceiling is generous for a
  // prolonged outage without going quiet for hours.
  const ceilingMs = 60_000;
  const atManyFailures = retryDelayMs(1_000);
  const atWayMoreFailures = retryDelayMs(1_000_000);

  expect(atManyFailures).toBeLessThanOrEqual(ceilingMs);
  expect(atWayMoreFailures).toBeLessThanOrEqual(ceilingMs);
  // Once capped, further failures must not keep increasing the delay.
  expect(atWayMoreFailures).toBe(atManyFailures);
});
