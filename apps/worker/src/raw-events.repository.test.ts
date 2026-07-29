import { afterAll, expect, test } from "bun:test";
import { createPrismaClient } from "@enumerator/db";
import { insertRawEvents } from "./raw-events.repository";

// T-18 / T-19: the repository's bulk insert reaches Postgres and ignores
// conflicts on the composite key (event_id, received_at). Drain (task 15)
// wires this to the queue later — here the batch is built and inserted
// directly, twice, and the row count is asserted before and after.
//
// T-23 (two rows, same event_id, different received_at) is already covered
// in packages/db/src/raw-event.test.ts and is deliberately not repeated here.
//
// Real test database only (TEST_DATABASE_URL, never DATABASE_URL) — a mocked
// insert would prove nothing about a conflict-ignore clause, which is the
// entire behaviour under test.
const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("TEST_DATABASE_URL must be set to run this test");
}

const prisma = createPrismaClient(connectionString);

// Unique per test run so a re-run, or a previous run's leftovers, can never
// collide with this batch's rows.
const runId = crypto.randomUUID();
const eventIdPrefix = `t-18-19-${runId}-`;
const receivedAt = new Date("2026-07-29T09:00:00.000Z");

const batch = Array.from({ length: 100 }, (_, index) => ({
  eventId: `${eventIdPrefix}${index}`,
  receivedAt,
  siteId: "site-1",
  visitorHash: "hash-1",
  path: "/",
  referrer: null,
  userAgent: null,
  country: null,
  sessionId: null,
}));

afterAll(async () => {
  await prisma.rawEvent.deleteMany({
    where: { eventId: { startsWith: eventIdPrefix } },
  });
  await prisma.$disconnect();
});

test("a batch of 100 events produces 100 rows in raw_events", async () => {
  await insertRawEvents(prisma, batch);

  const rows = await prisma.rawEvent.findMany({
    where: { eventId: { startsWith: eventIdPrefix } },
  });

  expect(rows).toHaveLength(100);
});

test("inserting the same batch twice leaves the row count unchanged, with no duplicates", async () => {
  await insertRawEvents(prisma, batch);
  await insertRawEvents(prisma, batch);

  const rows = await prisma.rawEvent.findMany({
    where: { eventId: { startsWith: eventIdPrefix } },
  });

  // Still exactly 100 — the conflict-ignore clause dropped every row of the
  // replay rather than erroring or duplicating.
  expect(rows).toHaveLength(100);

  const uniqueKeys = new Set(
    rows.map((row) => `${row.eventId}:${row.receivedAt.toISOString()}`),
  );
  expect(uniqueKeys.size).toBe(100);
});
