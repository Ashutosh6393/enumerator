import { z } from "zod";

export const IngestEventSchema = z.object({
  siteId: z.string(),
  eventId: z.string().uuid(),
  path: z.string(),
  referrer: z.string().optional(),
});

export type IngestEvent = z.infer<typeof IngestEventSchema>;

export const BufferedEventSchema = IngestEventSchema.extend({
  // Stamped by the route, not the worker: the worker may retry a queue
  // entry, so timestamping there would mean at-least-once counting instead
  // of at-least-once delivery.
  receivedAt: z.string().datetime(),
  visitorHash: z.string().length(64),
  country: z.string().nullable(),
  userAgent: z.string().nullable(),
});

export type BufferedEvent = z.infer<typeof BufferedEventSchema>;
