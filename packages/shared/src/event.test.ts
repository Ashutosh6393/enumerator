import { describe, expect, test } from "bun:test";
import { BufferedEventSchema, IngestEventSchema } from "./event";

const validIngestBody = {
  siteId: "site_abc123",
  eventId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  path: "/pricing",
};

const validBufferedPayload = {
  siteId: "site_abc123",
  eventId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  path: "/pricing",
  referrer: undefined,
  receivedAt: "2026-07-28T12:00:00.000Z",
  visitorHash: "a".repeat(64),
  country: null,
  userAgent: null,
};

describe("IngestEventSchema", () => {
  test("accepts a well-formed event with an optional referrer omitted", () => {
    const result = IngestEventSchema.safeParse(validIngestBody);

    expect(result.success).toBe(true);
  });

  test("accepts a well-formed event with a referrer present", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      referrer: "https://google.com",
    });

    expect(result.success).toBe(true);
  });

  // T-07 — malformed body is dropped: missing `path` fails to parse.
  test("rejects a body missing path", () => {
    const { path: _path, ...withoutPath } = validIngestBody;

    const result = IngestEventSchema.safeParse(withoutPath);

    expect(result.success).toBe(false);
  });

  test("rejects a body missing siteId", () => {
    const { siteId: _siteId, ...withoutSiteId } = validIngestBody;

    const result = IngestEventSchema.safeParse(withoutSiteId);

    expect(result.success).toBe(false);
  });

  test("rejects a body missing eventId", () => {
    const { eventId: _eventId, ...withoutEventId } = validIngestBody;

    const result = IngestEventSchema.safeParse(withoutEventId);

    expect(result.success).toBe(false);
  });

  // Edge case named in design.md: an entirely empty body fails to parse.
  test("rejects an empty body", () => {
    const result = IngestEventSchema.safeParse({});

    expect(result.success).toBe(false);
  });

  // Edge case named in design.md: path of "/" is a valid, boundary path.
  test("accepts a root path of /", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: "/",
    });

    expect(result.success).toBe(true);
  });

  // T-09 — unknown fields do not persist: extra keys are stripped, not rejected.
  test("drops an unknown field instead of rejecting the whole event", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      extraField: "x".repeat(4096),
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(Object.keys(result.data).sort()).toEqual(
        ["eventId", "path", "siteId"].sort(),
      );
      expect("extraField" in result.data).toBe(false);
    }
  });
});

describe("BufferedEventSchema", () => {
  test("accepts a well-formed buffered payload", () => {
    const result = BufferedEventSchema.safeParse(validBufferedPayload);

    expect(result.success).toBe(true);
  });

  test("rejects a payload missing receivedAt", () => {
    const { receivedAt: _receivedAt, ...withoutReceivedAt } =
      validBufferedPayload;

    const result = BufferedEventSchema.safeParse(withoutReceivedAt);

    expect(result.success).toBe(false);
  });

  test("rejects a payload missing visitorHash", () => {
    const { visitorHash: _visitorHash, ...withoutVisitorHash } =
      validBufferedPayload;

    const result = BufferedEventSchema.safeParse(withoutVisitorHash);

    expect(result.success).toBe(false);
  });

  test("accepts a null country as the stubbed value for this build step", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      country: null,
    });

    expect(result.success).toBe(true);
  });

  test("accepts a null userAgent when the request header was absent", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      userAgent: null,
    });

    expect(result.success).toBe(true);
  });

  // T-09, applied to the queue entry itself: an unknown field on the buffered
  // payload does not survive onto what actually gets pushed to Redis.
  test("drops an unknown field on the buffered payload", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      extraField: "x".repeat(4096),
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect("extraField" in result.data).toBe(false);
    }
  });
});
