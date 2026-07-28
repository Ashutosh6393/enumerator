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
  redis.disconnect();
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
});
