import { afterAll, expect, test } from "bun:test";
import Redis from "ioredis";
import { queueDepth } from "./health";

// T-24: queue depth is observable. N entries queued -> read health -> depth is N.
//
// Real Redis only (ADR-004's testing seam, CLAUDE.md "don't mock Redis or
// Postgres in the drain tests" — health.ts sits in the same trust boundary as
// drain.ts and a mocked LLEN would only prove a stub can be stubbed).
//
// Counting decision (made explicit per the task brief, not left ambiguous):
// queueDepth counts the QUEUE LIST ONLY, not the companion `:processing` list
// that drain() uses for in-flight entries. T-24's own wording — "N entries
// queued -> depth is N" — pins the queue list, and the narrower reading is
// what the task brief asks for absent a human call. This test asserts that
// choice unambiguously by putting entries on BOTH lists and expecting the
// depth to reflect only the queue list's count: if a later reader sees depth
// 0 while 100 entries sit on the processing list, this test is why that's the
// design, not a bug.
if (!process.env.REDIS_URL) {
  throw new Error("REDIS_URL must be set to run this test");
}

// Local to this file — never the shared client in another test file. See the
// 2026-07-29 Test revisions entry on `drain.test.ts`'s hook-ordering trap:
// a process-wide singleton disconnected from two files races.
const redis = new Redis(process.env.REDIS_URL);

const runId = crypto.randomUUID();
const queueKey = `enumerator:ingest:queue:test-health-${runId}`;
const processingKey = `${queueKey}:processing`;

afterAll(async () => {
  redis.disconnect();
});

test(
  "reports the queue list's length, ignoring entries mid-flight on the processing list",
  async () => {
    try {
      await redis.rpush(queueKey, "a", "b", "c");
      // Entries "in flight" on the processing list, as drain() leaves them
      // mid-batch. If queueDepth summed both lists, this would report 5.
      await redis.rpush(processingKey, "x", "y");

      const depth = await queueDepth(redis, queueKey);

      expect(depth).toBe(3);
    } finally {
      await redis.del(queueKey, processingKey);
    }
  },
  30_000,
);

test(
  "reports zero for a queue key that has never been pushed to",
  async () => {
    const emptyQueueKey = `enumerator:ingest:queue:test-health-empty-${runId}`;

    const depth = await queueDepth(redis, emptyQueueKey);

    expect(depth).toBe(0);
  },
  30_000,
);
