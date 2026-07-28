import { z } from "zod";

// why: visitorHash joins its inputs with \0, so a control character inside
// any field could forge that delimiter and collide two distinct visitors.
const CONTROL_CHARACTER_PATTERN = /[\x00-\x1f\x7f]/;
const noControlCharacters = (value: string) =>
  !CONTROL_CHARACTER_PATTERN.test(value);
const withoutControlCharacters = <T extends z.ZodString>(schema: T) =>
  schema.refine(noControlCharacters, {
    message: "must not contain control characters",
  });

export const IngestEventSchema = z.object({
  siteId: withoutControlCharacters(z.string()),
  eventId: z.string().uuid(),
  path: withoutControlCharacters(z.string()),
  referrer: withoutControlCharacters(z.string()).optional(),
});

export type IngestEvent = z.infer<typeof IngestEventSchema>;

export const BufferedEventSchema = IngestEventSchema.extend({
  // Stamped by the route, not the worker: the worker may retry a queue
  // entry, so timestamping there would mean at-least-once counting instead
  // of at-least-once delivery.
  receivedAt: z.string().datetime(),
  visitorHash: z.string().length(64),
  country: z.string().nullable(),
  userAgent: withoutControlCharacters(z.string()).nullable(),
});

export type BufferedEvent = z.infer<typeof BufferedEventSchema>;
