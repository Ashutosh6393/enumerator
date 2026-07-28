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

  // T-25 — control characters never reach the hash: a literal NUL in any
  // string field must be rejected at the boundary, since visitorHash joins
  // its inputs with \0 and a \0 inside a field could forge that delimiter.
  test("rejects a siteId containing a literal NUL", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      siteId: "site_abc\x00123",
    });

    expect(result.success).toBe(false);
  });

  test("rejects a path containing a literal NUL", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: "/pricing\0/evil",
    });

    expect(result.success).toBe(false);
  });

  test("rejects a referrer containing a literal NUL", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      referrer: "https://google.com\0",
    });

    expect(result.success).toBe(false);
  });

  test("rejects an eventId containing a literal NUL", () => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      eventId: "3fa85f64-5717-4562-b3fc-2c963f66af\0a",
    });

    expect(result.success).toBe(false);
  });

  // T-25 — the guard is not NUL-specific: any C0 control character, and DEL,
  // must be refused, not just \0.
  test.each([
    ["newline", "\n"],
    ["carriage return", "\r"],
    ["tab", "\t"],
    ["unit separator (0x1F)", "\x1f"],
    ["DEL (0x7F)", "\x7f"],
  ])("rejects a path containing a %s control character", (_name, char) => {
    const result = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: `/pricing${char}evil`,
    });

    expect(result.success).toBe(false);
  });

  // The guard must not be too aggressive: ordinary ASCII and non-ASCii
  // Unicode above the control range still parse.
  test("accepts a realistic path, referrer, and root path unaffected by the control-character guard", () => {
    const pathResult = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: "/blog/post-1",
    });
    const referrerResult = IngestEventSchema.safeParse({
      ...validIngestBody,
      referrer: "https://www.google.com/search?q=analytics",
    });
    const rootPathResult = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: "/",
    });

    expect(pathResult.success).toBe(true);
    expect(referrerResult.success).toBe(true);
    expect(rootPathResult.success).toBe(true);
  });

  test("accepts a path containing non-ASCII Unicode such as an accent or an emoji", () => {
    const accentedResult = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: "/café",
    });
    const emojiResult = IngestEventSchema.safeParse({
      ...validIngestBody,
      path: "/blog/\u{1f389}",
    });

    expect(accentedResult.success).toBe(true);
    expect(emojiResult.success).toBe(true);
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

  // T-25 — a userAgent carrying a \0 could forge the visitorHash delimiter.
  test("rejects a userAgent containing a literal NUL", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      userAgent: "Mozilla/5.0\0(evil)",
    });

    expect(result.success).toBe(false);
  });

  test("rejects a userAgent containing another C0 control character", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      userAgent: "Mozilla/5.0\n(evil)",
    });

    expect(result.success).toBe(false);
  });

  test("still accepts a null userAgent alongside the control-character guard", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      userAgent: null,
    });

    expect(result.success).toBe(true);
  });

  test("accepts a realistic user agent string", () => {
    const result = BufferedEventSchema.safeParse({
      ...validBufferedPayload,
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    });

    expect(result.success).toBe(true);
  });
});
