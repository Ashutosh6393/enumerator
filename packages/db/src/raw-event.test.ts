import { afterAll, expect, test } from "bun:test";
import { createPrismaClient } from "./client";

// T-23: the primary key is (event_id, received_at), not event_id alone.
// This matters because the worker's conflict-ignore insert only dedupes a
// replayed event when it carries the SAME received_at as the first insert.
// If the composite key were just event_id, two rows with the same event_id
// and different received_at would collide and the second would be dropped —
// which would hide the exact bug T-19/T-20 exist to catch.
//
// Uses a real Postgres test database (TEST_DATABASE_URL), never DATABASE_URL
// or DIRECT_URL.
const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("TEST_DATABASE_URL must be set to run this test");
}

const prisma = createPrismaClient(connectionString);

const eventId = `t-23-${crypto.randomUUID()}`;
const duplicateEventId = `t-23-dup-${crypto.randomUUID()}`;
const firstReceivedAt = new Date("2026-07-29T10:00:00.000Z");
const secondReceivedAt = new Date("2026-07-29T10:00:01.000Z");

afterAll(async () => {
  await prisma.rawEvent.deleteMany({ where: { eventId } });
  await prisma.rawEvent.deleteMany({ where: { eventId: duplicateEventId } });
  await prisma.$disconnect();
});

test("two rows with the same event_id but different received_at both persist", async () => {
  await prisma.rawEvent.create({
    data: {
      eventId,
      receivedAt: firstReceivedAt,
      siteId: "site-1",
      visitorHash: "hash-1",
      path: "/",
    },
  });

  await prisma.rawEvent.create({
    data: {
      eventId,
      receivedAt: secondReceivedAt,
      siteId: "site-1",
      visitorHash: "hash-1",
      path: "/",
    },
  });

  const rows = await prisma.rawEvent.findMany({
    where: { eventId },
    orderBy: { receivedAt: "asc" },
  });

  expect(rows).toHaveLength(2);
  expect(rows[0]?.receivedAt).toEqual(firstReceivedAt);
  expect(rows[1]?.receivedAt).toEqual(secondReceivedAt);
});

test("a true duplicate — same event_id AND same received_at — is rejected", async () => {
  await prisma.rawEvent.create({
    data: {
      eventId: duplicateEventId,
      receivedAt: firstReceivedAt,
      siteId: "site-1",
      visitorHash: "hash-1",
      path: "/",
    },
  });

  // Same composite key as the row above. Combined with the "different
  // received_at" test, this pins the key to exactly (event_id, received_at):
  // that test rules out event_id alone as the key, this one proves the
  // composite key is actually enforced.
  //
  // Not using `expect(...).rejects` here: Prisma's returned promise is a
  // custom `PrismaPromise`, and bun:test's `.rejects` matcher does not
  // recognise it as awaitable — asserting via try/catch instead.
  let didReject = false;
  try {
    await prisma.rawEvent.create({
      data: {
        eventId: duplicateEventId,
        receivedAt: firstReceivedAt,
        siteId: "site-1",
        visitorHash: "hash-1",
        path: "/",
      },
    });
  } catch {
    didReject = true;
  }
  expect(didReject).toBe(true);

  const rows = await prisma.rawEvent.findMany({
    where: { eventId: duplicateEventId, receivedAt: firstReceivedAt },
  });
  expect(rows).toHaveLength(1);
});
