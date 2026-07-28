import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { INGEST_QUEUE_KEY, redis } from "../../../server/lib/redis";
import { POST } from "./route";

// Integration test: hits a real (hosted) Redis, per ADR-004's testing seam.
// The 1s commandTimeout in lib/redis.ts is production-tuned for the ingest
// path; raise it here only, so a slow round trip across the internet doesn't
// flake the test.
redis.options.commandTimeout = 5_000;

beforeEach(async () => {
  await redis.del(INGEST_QUEUE_KEY);
});

afterAll(async () => {
  await redis.del(INGEST_QUEUE_KEY);
  // Do not disconnect: `redis` is a process-wide singleton (see
  // server/lib/redis.ts) shared with every other test file. Disconnecting
  // here kills the connection for whichever Redis-using file runs after
  // this one in the same `bun test` process.
});

function validBody() {
  return {
    siteId: process.env.SITE_ID,
    eventId: randomUUID(),
    path: "/",
  };
}

describe("POST /api/e", () => {
  // T-05 — valid event is enqueued: valid body + matching origin → POST →
  // 204, empty body, one entry on the Redis queue list.
  test("enqueues one entry and responds 204 with an empty body for a valid event", async () => {
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
      },
      body: JSON.stringify(validBody()),
    });

    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(1);
  });

  // T-08 — oversized body is rejected before parsing: body over the cap →
  // POST → 204, queue unchanged, no parse attempted. The body is otherwise
  // entirely valid (real siteId, UUID eventId, matching origin, no control
  // characters) — padded past the 8192-byte cap only via the `referrer`
  // field, printable characters only, so the only possible reason it does
  // not land on the queue is the size cap itself.
  test("does not enqueue a request whose body exceeds the size cap", async () => {
    const oversizedBody = {
      ...validBody(),
      referrer: "a".repeat(9000),
    };
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
      },
      body: JSON.stringify(oversizedBody),
    });

    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-06 — buffered payload carries a server-stamped `receivedAt`: a client
  // that sends its own (wrong) `receivedAt` must not have it survive. The
  // composite key is (event_id, received_at), so a client- or worker-supplied
  // timestamp would silently break the at-least-once guarantee on replay.
  test("stamps receivedAt itself and ignores a client-supplied value", async () => {
    const clientSuppliedReceivedAt = "2000-01-01T00:00:00.000Z";
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
      },
      body: JSON.stringify({
        ...validBody(),
        receivedAt: clientSuppliedReceivedAt,
      }),
    });

    const beforePost = Date.now();
    const response = await POST(request);
    const afterPost = Date.now();

    expect(response.status).toBe(204);

    const [rawEntry] = await redis.lrange(INGEST_QUEUE_KEY, 0, -1);
    expect(rawEntry).toBeDefined();
    const bufferedEvent = JSON.parse(rawEntry as string);

    expect(bufferedEvent.receivedAt).not.toBe(clientSuppliedReceivedAt);
    const receivedAtMs = new Date(bufferedEvent.receivedAt).getTime();
    // Within a few seconds of the actual request, not the year 2000.
    expect(receivedAtMs).toBeGreaterThanOrEqual(beforePost - 5_000);
    expect(receivedAtMs).toBeLessThanOrEqual(afterPost + 5_000);
  });

  // T-04 — the IP never survives: a recognisable IP in `x-forwarded-for` must
  // not appear anywhere in the queued entry, neither as a field nor as a
  // substring of the serialised payload. Asserting on the full dotted-quad
  // form only — a lone digit like "0" appears in almost every hex digest by
  // chance, so a per-octet assertion cannot hold against a correct
  // implementation (see this spec's Test revisions table).
  test("never persists the request's IP address in the queued entry", async () => {
    const clientIp = "203.0.113.55";
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
        "x-forwarded-for": clientIp,
      },
      body: JSON.stringify(validBody()),
    });

    const response = await POST(request);
    expect(response.status).toBe(204);

    const [rawEntry] = await redis.lrange(INGEST_QUEUE_KEY, 0, -1);
    expect(rawEntry).toBeDefined();
    const bufferedEvent = JSON.parse(rawEntry as string);

    expect(bufferedEvent.ip).toBeUndefined();
    expect(rawEntry as string).not.toContain(clientIp);
  });

  // T-07 — malformed body is dropped: a body missing the required `path`
  // field must not be enqueued, but still returns 204 like every other
  // outcome.
  test("does not enqueue a request whose body is missing a required field", async () => {
    const { path: _path, ...bodyMissingPath } = validBody();
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
      },
      body: JSON.stringify(bodyMissingPath),
    });

    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-09 — unknown fields do not persist: an extra field the schema doesn't
  // know about is stripped, not grounds for rejecting the whole event (an
  // earlier revision of the shared schema used `.strict()`, which this test
  // would have caught). Padded with ordinary printable characters — the
  // shared schema rejects C0 control characters and DEL in every string
  // field — and kept under the 8192-byte cap so T-08's guard isn't what
  // rejects it.
  test("enqueues the event but strips an unknown field from the queue entry", async () => {
    const bodyWithUnknownField = {
      ...validBody(),
      unknownField: "a".repeat(4000),
    };
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
      },
      body: JSON.stringify(bodyWithUnknownField),
    });

    const response = await POST(request);
    expect(response.status).toBe(204);

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(1);

    const [rawEntry] = await redis.lrange(INGEST_QUEUE_KEY, 0, -1);
    expect(rawEntry).toBeDefined();
    const bufferedEvent = JSON.parse(rawEntry as string);

    expect(bufferedEvent.unknownField).toBeUndefined();
    expect(Object.keys(bufferedEvent)).not.toContain("unknownField");
  });
});
