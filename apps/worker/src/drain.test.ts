import { afterAll, expect, test } from "bun:test";
import { createPrismaClient } from "@enumerator/db";
import { BufferedEventSchema } from "@enumerator/shared";
import Redis from "ioredis";
import { drain } from "./drain";

// T-18: a batch reaches Postgres. 100 entries on the queue, run drain once,
// 100 rows land in raw_events.
//
// Real Redis and a real test database only (ADR-004's testing seam) — a
// mocked queue would prove nothing about drain actually moving entries from
// one system into the other.
const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("TEST_DATABASE_URL must be set to run this test");
}
if (!process.env.REDIS_URL) {
  throw new Error("REDIS_URL must be set to run this test");
}

const prisma = createPrismaClient(connectionString);
const redis = new Redis(process.env.REDIS_URL);

// Unique per test run: a private queue key so this test never drains a real
// queue or collides with a concurrent run. `eventId` has to be a real UUID —
// `IngestEventSchema.eventId` is `z.string().uuid()`, so a `t-18-<runId>-`
// prefix fails BufferedEventSchema.parse() below. `siteId` has no format
// constraint (just no control characters), so the run is scoped by a unique
// siteId instead and rows are found/cleaned up by that.
const runId = crypto.randomUUID();
const queueKey = `enumerator:ingest:queue:test-t18-${runId}`;
const siteId = `t-18-${runId}`;

const receivedAt = new Date("2026-07-29T09:00:00.000Z").toISOString();

const events = Array.from({ length: 100 }, () => {
  const event = {
    siteId,
    eventId: crypto.randomUUID(),
    path: "/",
    receivedAt,
    visitorHash: "a".repeat(64),
    country: null,
    userAgent: null,
  };

  // Guard the fixture against drifting out of sync with the schema it is
  // meant to represent — the route writes BufferedEventSchema JSON, so the
  // fixture must actually satisfy it.
  return BufferedEventSchema.parse(event);
});

afterAll(async () => {
  await redis.del(queueKey);
  await prisma.rawEvent.deleteMany({ where: { siteId } });
  await prisma.$disconnect();
  redis.disconnect();
});

test(
  "100 entries on the queue produce 100 rows in raw_events after one drain",
  async () => {
    await redis.rpush(queueKey, ...events.map((event) => JSON.stringify(event)));

    await drain(redis, prisma, queueKey);

    const rows = await prisma.rawEvent.findMany({
      where: { siteId },
    });

    expect(rows).toHaveLength(100);
  },
  // drain does one Redis round trip per entry (LMOVE, then LREM) rather than
  // a single batched call — that's what gives at-least-once its recovery
  // point (see drain.ts). Over a hosted Upstash instance that's ~200 round
  // trips for a batch of 100, which the design doc's own "integration tests
  // cross the internet" note already flags as needing a longer test timeout
  // rather than a looser production commandTimeout.
  60_000,
);

// T-19: draining the same batch twice must not duplicate rows. The queue
// entry's `receivedAt` is stamped by the route and travels inside the JSON
// payload — a replay has to push the *identical* JSON (same receivedAt) for
// the composite key (event_id, received_at) to collide and let the
// conflict-ignore in insertRawEvents suppress the second write. If drain (or
// its caller) re-stamped receivedAt on replay, this test would see 200 rows
// instead of 100.
{
  const runId = crypto.randomUUID();
  const queueKey = `enumerator:ingest:queue:test-t19-${runId}`;
  const siteId = `t-19-${runId}`;
  const receivedAt = new Date("2026-07-29T09:00:00.000Z").toISOString();

  const events = Array.from({ length: 100 }, () =>
    BufferedEventSchema.parse({
      siteId,
      eventId: crypto.randomUUID(),
      path: "/",
      receivedAt,
      visitorHash: "a".repeat(64),
      country: null,
      userAgent: null,
    }),
  );
  const payloads = events.map((event) => JSON.stringify(event));

  // Cleanup happens inline (try/finally) rather than via afterAll: T-18's
  // afterAll above is registered first and disconnects the shared redis/
  // prisma clients once every test in the file has run. afterAll hooks fire
  // in registration order, so a later-registered afterAll here would run
  // against already-disconnected clients. Inline cleanup runs while the
  // clients are still live, before T-18's afterAll ever fires.
  test(
    "draining the same batch twice leaves the row count unchanged, no duplicates",
    async () => {
      try {
        await redis.rpush(queueKey, ...payloads);
        await drain(redis, prisma, queueKey);

        // Replay: push the identical JSON again (same eventId, same receivedAt).
        await redis.rpush(queueKey, ...payloads);
        await drain(redis, prisma, queueKey);

        const rows = await prisma.rawEvent.findMany({ where: { siteId } });
        expect(rows).toHaveLength(100);

        const keys = new Set(rows.map((row) => `${row.eventId}:${row.receivedAt.toISOString()}`));
        expect(keys.size).toBe(100);
      } finally {
        await redis.del(queueKey);
        await prisma.rawEvent.deleteMany({ where: { siteId } });
      }
    },
    120_000,
  );
}

// T-21: a drain cycle is bounded at MAX_BATCH_SIZE (100). 250 entries queued,
// one cycle, at most 100 rows land AND the remaining ~150 are still sitting
// on the queue afterwards. Asserting the leftover queue length is what makes
// this a test of the bound rather than a test that merely tolerates a slow
// insert — a drain that (incorrectly) looped until the queue was empty would
// still pass a rows-only assertion.
{
  const runId = crypto.randomUUID();
  const queueKey = `enumerator:ingest:queue:test-t21-${runId}`;
  const siteId = `t-21-${runId}`;
  const receivedAt = new Date("2026-07-29T09:00:00.000Z").toISOString();

  const events = Array.from({ length: 250 }, () =>
    BufferedEventSchema.parse({
      siteId,
      eventId: crypto.randomUUID(),
      path: "/",
      receivedAt,
      visitorHash: "a".repeat(64),
      country: null,
      userAgent: null,
    }),
  );

  test(
    "a single drain cycle consumes at most 100 of 250 queued entries",
    async () => {
      try {
        await redis.rpush(queueKey, ...events.map((event) => JSON.stringify(event)));

        await drain(redis, prisma, queueKey);

        const rows = await prisma.rawEvent.findMany({ where: { siteId } });
        expect(rows.length).toBeLessThanOrEqual(100);

        const remaining = await redis.llen(queueKey);
        expect(remaining).toBe(250 - rows.length);
        expect(remaining).toBeGreaterThan(0);
      } finally {
        await redis.del(queueKey);
        await prisma.rawEvent.deleteMany({ where: { siteId } });
      }
    },
    150_000,
  );
}

// No test ID in design.md for this one — it exists because task 15's own
// description requires re-validating the payload on process, and drain.ts's
// comment claims a malformed entry can never wedge a cycle. That claim is
// unproven without this test. Push a mix of valid entries, one entry that
// isn't JSON at all, and one that's valid JSON but fails BufferedEventSchema
// (missing `path`). drain must not throw, the valid entries must land, and
// the two bad entries must be gone from both the queue and the processing
// list — a bad entry left on the processing list would be re-read forever.
{
  const runId = crypto.randomUUID();
  const queueKey = `enumerator:ingest:queue:test-malformed-${runId}`;
  const processingKey = `${queueKey}:processing`;
  const siteId = `t-malformed-${runId}`;
  const receivedAt = new Date("2026-07-29T09:00:00.000Z").toISOString();

  const validEvents = Array.from({ length: 5 }, () =>
    BufferedEventSchema.parse({
      siteId,
      eventId: crypto.randomUUID(),
      path: "/",
      receivedAt,
      visitorHash: "a".repeat(64),
      country: null,
      userAgent: null,
    }),
  );

  const notJson = "{not json";
  const invalidSchema = JSON.stringify({
    siteId,
    eventId: crypto.randomUUID(),
    // path deliberately omitted — fails BufferedEventSchema
    receivedAt,
    visitorHash: "a".repeat(64),
    country: null,
    userAgent: null,
  });

  test(
    "a malformed queue entry is dropped without wedging the cycle",
    async () => {
      try {
        await redis.rpush(
          queueKey,
          ...validEvents.map((event) => JSON.stringify(event)),
          notJson,
          invalidSchema,
        );

        await drain(redis, prisma, queueKey);

        const rows = await prisma.rawEvent.findMany({ where: { siteId } });
        expect(rows).toHaveLength(5);

        const remainingQueue = await redis.lrange(queueKey, 0, -1);
        expect(remainingQueue).not.toContain(notJson);
        expect(remainingQueue).not.toContain(invalidSchema);

        const remainingProcessing = await redis.lrange(processingKey, 0, -1);
        expect(remainingProcessing).not.toContain(notJson);
        expect(remainingProcessing).not.toContain(invalidSchema);
      } finally {
        await redis.del(queueKey, processingKey);
        await prisma.rawEvent.deleteMany({ where: { siteId } });
      }
    },
    60_000,
  );
}
