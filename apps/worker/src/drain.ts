import type { PrismaClient } from "@enumerator/db";
import { BufferedEventSchema } from "@enumerator/shared";
import type { Redis } from "ioredis";
import { insertRawEvents, type RawEventInput } from "./raw-events.repository";

const MAX_BATCH_SIZE = 100;

// Returns undefined rather than throwing, so an unparseable entry fails the
// schema check below on the same path as a well-formed but invalid one.
function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

// ioredis gives one [error, result] pair per command in a pipeline, and a
// failed command does not reject the `exec()`. The sequential version this
// replaced threw at the first failing command, so rethrowing here keeps that
// behaviour: whatever was already moved stays on the processing list, which
// is exactly the recoverable state the old loop left behind.
function throwFirstError(results: [Error | null, unknown][] | null): void {
  for (const [error] of results ?? []) {
    if (error) {
      throw error;
    }
  }
}

// One cycle: move up to 100 entries onto a companion processing list, insert
// them, then remove only what was actually inserted. Insert-before-LREM is
// what makes this at-least-once rather than at-most-once: if the process
// dies between insert and LREM, the entry is still on the processing list
// and a later recovery pass (task 17) can find it again. Removing first
// would risk losing an entry that never made it into Postgres.
//
// The processing list key is derived per call, not a module constant,
// because callers (including this test) use a disposable per-run queue key
// and the processing list must stay scoped alongside it.
export async function drain(
  redis: Redis,
  prisma: PrismaClient,
  queueKey: string,
): Promise<void> {
  const processingKey = `${queueKey}:processing`;

  // Size the batch from the queue depth so an idle cycle costs one round trip
  // instead of MAX_BATCH_SIZE no-op LMOVEs. The read is deliberately racy: if
  // the queue grew since, the surplus waits for the next cycle, and if it
  // shrank, the extra LMOVEs return null and are skipped below. Neither can
  // exceed the bound, which is what T-21 pins.
  const queueDepth = await redis.llen(queueKey);
  if (queueDepth === 0) {
    return;
  }
  const batchSize = Math.min(queueDepth, MAX_BATCH_SIZE);

  // One round trip for the whole batch. A pipeline only batches delivery — it
  // does not merge the commands — so each LMOVE is still executed atomically
  // server-side, and the per-entry crash safety that makes LMOVE the right
  // primitive here is unchanged. LPOP + RPUSH would be one command shorter and
  // would lose an entry that died between the two.
  const moves = redis.pipeline();
  for (let i = 0; i < batchSize; i++) {
    moves.lmove(queueKey, processingKey, "LEFT", "RIGHT");
  }
  const moved = await moves.exec();
  throwFirstError(moved);

  const rawEntries = (moved ?? [])
    .map(([, value]) => value)
    // A null means the queue emptied under us — skip it, do not treat it as an
    // entry. Anything non-string is not something we put on the list.
    .filter((value): value is string => typeof value === "string");

  if (rawEntries.length === 0) {
    return;
  }

  const rowsToInsert: RawEventInput[] = [];
  for (const raw of rawEntries) {
    // Re-validate: this payload crossed a process boundary via the queue,
    // so it is an external input again even though the route already
    // validated it once (errors-and-validation.md: parse at every boundary).
    // JSON.parse throws on a syntactically invalid entry, and an uncaught
    // throw here would escape before the LREM below — leaving the same bad
    // entry on the processing list to be re-read and re-thrown on every
    // later cycle. Both failure modes have to be caught for the drop below
    // to actually be a drop.
    const result = BufferedEventSchema.safeParse(safeJsonParse(raw));
    if (!result.success) {
      // A malformed entry can never become valid on a later pass, so
      // dropping it here (rather than leaving it on the processing list)
      // is what keeps drain from wedging on it forever.
      continue;
    }

    const event = result.data;
    rowsToInsert.push({
      eventId: event.eventId,
      receivedAt: new Date(event.receivedAt),
      siteId: event.siteId,
      visitorHash: event.visitorHash,
      path: event.path,
      referrer: event.referrer ?? null,
      userAgent: event.userAgent,
      country: event.country,
      sessionId: null,
    });
  }

  await insertRawEvents(prisma, rowsToInsert);

  // Only remove entries from the processing list once the insert has
  // returned successfully - see the insert-before-LREM note above. One round
  // trip again; `count: 1` per entry so duplicate payloads on the list lose
  // exactly one copy each rather than all of them.
  const removals = redis.pipeline();
  for (const raw of rawEntries) {
    removals.lrem(processingKey, 1, raw);
  }
  throwFirstError(await removals.exec());
}

// Runs once at worker boot, before the first drain() cycle. A prior process
// can die between LMOVE and LREM (see the insert-before-LREM note above),
// leaving entries stranded on the processing list forever unless something
// puts them back on the queue. Re-inserting an already-persisted entry is
// safe here for the same reason drain()'s replay (T-19) is safe: the queue
// payload carries the route-stamped `receivedAt`, so a recovered entry has
// the identical (event_id, received_at) key and insertRawEvents' conflict-
// ignore drops the duplicate rather than double-counting it.
//
// LMOVE ... RIGHT LEFT (processing's right end onto the queue's left end)
// rather than a single RPOPLPUSH/RPUSH loop in the other direction: drain()
// reads the queue from the left, so entries must be re-queued in their
// original arrival order, not reversed. Moving the processing list's right
// end onto the queue's left end, oldest-first, preserves that order.
export async function recoverProcessing(redis: Redis, queueKey: string): Promise<number> {
  const processingKey = `${queueKey}:processing`;

  const processingDepth = await redis.llen(processingKey);
  if (processingDepth === 0) {
    return 0;
  }

  const moves = redis.pipeline();
  for (let i = 0; i < processingDepth; i++) {
    moves.lmove(processingKey, queueKey, "RIGHT", "LEFT");
  }
  const moved = await moves.exec();
  throwFirstError(moved);

  return (moved ?? []).filter(([, value]) => value !== null).length;
}
