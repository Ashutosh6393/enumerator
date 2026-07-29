import type { PrismaClient } from "@enumerator/db";

// Column order for the bulk insert. snake_case to match the database; the
// input type below is camelCase to match the rest of the app.
const COLUMNS = [
  "event_id",
  "received_at",
  "site_id",
  "visitor_hash",
  "path",
  "referrer",
  "user_agent",
  "country",
  "session_id",
] as const;

export type RawEventInput = {
  eventId: string;
  receivedAt: Date;
  siteId: string;
  visitorHash: string;
  path: string;
  referrer: string | null;
  userAgent: string | null;
  country: string | null;
  sessionId: string | null;
};

// Raw SQL is permitted in this file only (tech-stack.yaml `raw_sql_exception`,
// ADR-010): Prisma's `createMany` cannot express `ON CONFLICT (...) DO NOTHING`
// against the composite key `(event_id, received_at)`, which is what makes a
// replayed batch produce no duplicates.
//
// Every value is bound as a numbered parameter ($1, $2, ...) built from the
// row/column position alone — nothing from `events` is ever concatenated into
// the query string, so the dynamic-length VALUES list stays parameterised even
// though it goes through `$executeRawUnsafe`.
export async function insertRawEvents(
  prisma: PrismaClient,
  events: RawEventInput[],
): Promise<void> {
  if (events.length === 0) {
    return;
  }

  const values: unknown[] = [];
  const rowPlaceholders = events.map((event, rowIndex) => {
    const row = [
      event.eventId,
      event.receivedAt,
      event.siteId,
      event.visitorHash,
      event.path,
      event.referrer,
      event.userAgent,
      event.country,
      event.sessionId,
    ];
    values.push(...row);
    const base = rowIndex * COLUMNS.length;
    const placeholders = row.map((_, colIndex) => `$${base + colIndex + 1}`);
    return `(${placeholders.join(", ")})`;
  });

  await prisma.$executeRawUnsafe(
    `INSERT INTO raw_events (${COLUMNS.join(", ")})
     VALUES ${rowPlaceholders.join(", ")}
     ON CONFLICT (event_id, received_at) DO NOTHING`,
    ...values,
  );
}
