import { afterAll, expect, test } from "bun:test";
import { createPrismaClient } from "@enumerator/db";
import { BufferedEventSchema } from "@enumerator/shared";
import Redis from "ioredis";
import { drain, recoverProcessing } from "./drain";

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

// T-20: a mid-batch crash loses nothing, and — the property that matters —
// nothing is double-counted either. A real crash leaves two kinds of debris
// on the processing list: entries whose row never made it into Postgres
// (the insert never ran), and entries whose row DID land (the crash hit
// between insertRawEvents returning and the LREM that would have cleared
// them). recoverProcessing must return every one of these entries to the
// queue so a later drain() picks them up, and drain's own conflict-ignore
// insert must then produce exactly one row per event — not a second row for
// the subset that was already inserted before the "crash".
//
// This is simulated directly against Redis/Postgres rather than by killing
// a real process, per the coder brief: RPUSH straight onto `${queueKey}:processing`
// (as if an earlier drain() cycle had already LMOVE'd these entries there),
// and pre-insert a subset of the same events into raw_events (as if that
// cycle's insertRawEvents had already succeeded before the crash). A
// recovery that duplicates every recovered event would still pass a test
// that only ever left never-inserted entries behind — this fixture is
// deliberately built to catch that.
{
  const runId = crypto.randomUUID();
  const queueKey = `enumerator:ingest:queue:test-t20-${runId}`;
  const processingKey = `${queueKey}:processing`;
  const siteId = `t-20-${runId}`;
  const receivedAt = new Date("2026-07-29T09:00:00.000Z").toISOString();

  const events = Array.from({ length: 10 }, () =>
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

  // The first 4 of the 10 crashed entries already reached Postgres before
  // the simulated crash; the remaining 6 never did. Both groups are still
  // sitting on the processing list, exactly as a real mid-batch crash would
  // leave them (insert-before-LREM — see drain.ts).
  const alreadyInsertedEvents = events.slice(0, 4);

  test(
    "recovering a crashed processing list and re-draining lands every event exactly once",
    async () => {
      try {
        // Arrange the crash state: nothing on the queue, everything on the
        // processing list, and a subset already persisted.
        await redis.rpush(processingKey, ...events.map((event) => JSON.stringify(event)));

        await prisma.rawEvent.createMany({
          data: alreadyInsertedEvents.map((event) => ({
            eventId: event.eventId,
            receivedAt: new Date(event.receivedAt),
            siteId: event.siteId,
            visitorHash: event.visitorHash,
            path: event.path,
            referrer: event.referrer ?? null,
            userAgent: event.userAgent,
            country: event.country,
            sessionId: null,
          })),
        });

        // Act: the worker "restarts" — recovery moves the crash debris back
        // onto the queue, then a normal drain cycle processes it.
        const recoveredCount = await recoverProcessing(redis, queueKey);
        expect(recoveredCount).toBe(10);

        await drain(redis, prisma, queueKey);

        // Assert: exactly one row per event — the already-inserted 4 were
        // not duplicated, and the never-inserted 6 landed.
        const rows = await prisma.rawEvent.findMany({ where: { siteId } });
        expect(rows).toHaveLength(10);

        const keys = new Set(rows.map((row) => `${row.eventId}:${row.receivedAt.toISOString()}`));
        expect(keys.size).toBe(10);

        // Both lists are fully drained — nothing left orphaned.
        expect(await redis.llen(queueKey)).toBe(0);
        expect(await redis.llen(processingKey)).toBe(0);
      } finally {
        await redis.del(queueKey, processingKey);
        await prisma.rawEvent.deleteMany({ where: { siteId } });
      }
    },
    60_000,
  );
}

// T-22: Postgres unreachable must lose nothing, and drain() must surface the
// failure rather than swallow it. That second property decides who owns the
// retry: task 17's growing backoff (ADR-016) lives in index.ts's loop, and
// the loop can only grow its failure count on a failure it can see. If
// drain() swallowed the error here, the loop would spin at the base poll
// interval forever and "growing delay" would have nothing to react to.
//
// The unreachable client is local to this test and disconnected inline —
// never TEST_DATABASE_URL. This is deliberately the test called out in the
// 2026-07-30 session note as "precisely the test that will disturb a
// parallel neighbour", so it must never touch the shared `prisma`/`redis`
// clients declared above beyond the ordinary queue operations every other
// test in this file already performs against them.
{
  const runId = crypto.randomUUID();
  const queueKey = `enumerator:ingest:queue:test-t22-${runId}`;
  const processingKey = `${queueKey}:processing`;
  const siteId = `t-22-${runId}`;
  const receivedAt = new Date("2026-07-29T09:00:00.000Z").toISOString();

  const events = Array.from({ length: 5 }, () =>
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
    "entries stay recoverable and nothing is dropped when Postgres is unreachable",
    async () => {
      // Port 1 on loopback: nothing listens there, so the connection is
      // refused immediately instead of timing out. No real database — test
      // or otherwise — is ever touched by this client.
      const unreachablePrisma = createPrismaClient(
        "postgresql://postgres:postgres@127.0.0.1:1/postgres",
      );

      try {
        await redis.rpush(queueKey, ...events.map((event) => JSON.stringify(event)));

        // drain() moves entries onto the processing list before it ever
        // touches Postgres (insert-before-LREM, drain.ts), so the failed
        // insert below must still leave all 5 sitting there — and it must
        // reject, not resolve, for the loop above to ever see the failure.
        //
        // Plain try/catch rather than `expect(...).rejects.toThrow()`: that
        // matcher was found to hang indefinitely against this exact
        // rejection (a Prisma driver-adapter connection error) under this
        // bun version, while a manual try/catch on the identical promise
        // resolves in under a second — verified in isolation outside this
        // suite. Tracked as a bun:test quirk, not a change of what's proved.
        let drainThrew = false;
        try {
          await drain(redis, unreachablePrisma, queueKey);
        } catch {
          drainThrew = true;
        }
        expect(drainThrew).toBe(true);

        const rows = await prisma.rawEvent.findMany({ where: { siteId } });
        expect(rows).toHaveLength(0);

        expect(await redis.llen(queueKey)).toBe(0);
        expect(await redis.llen(processingKey)).toBe(5);

        // recoverProcessing (task 16) is what turns "stranded on the
        // processing list" into "recoverable" — it must return every entry
        // to the queue with nothing lost.
        const recoveredCount = await recoverProcessing(redis, queueKey);
        expect(recoveredCount).toBe(5);
        expect(await redis.llen(queueKey)).toBe(5);
        expect(await redis.llen(processingKey)).toBe(0);

        const recoveredEntries = await redis.lrange(queueKey, 0, -1);
        const recoveredEventIds = new Set(
          recoveredEntries.map((raw) => (JSON.parse(raw) as { eventId: string }).eventId),
        );
        expect(recoveredEventIds).toEqual(new Set(events.map((event) => event.eventId)));
      } finally {
        await redis.del(queueKey, processingKey);
        await prisma.rawEvent.deleteMany({ where: { siteId } });
        await unreachablePrisma.$disconnect();
      }
    },
    60_000,
  );
}
