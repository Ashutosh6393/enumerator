import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { env } from "../../../server/lib/env";
import { INGEST_QUEUE_KEY, redis } from "../../../server/lib/redis";
import * as visitorHashModule from "../../../server/lib/visitor-hash";
import { POST } from "./route";

// Integration test: hits a real (hosted) Redis, per ADR-004's testing seam.
// The 1s commandTimeout in lib/redis.ts is production-tuned for the ingest
// path; raise it here only, so a slow round trip across the internet doesn't
// flake the test.
redis.options.commandTimeout = 5_000;

// T-14/T-15/T-16 key hygiene: these tests create real fixed-window counters
// (`enumerator:ratelimit:site:<siteId>` / `enumerator:ratelimit:ip:<ip>`) in
// the shared hosted Redis. Sweeping the whole `ratelimit` namespace, rather
// than tracking individual keys, means a later run never inherits an
// exhausted counter from an earlier one and fails for no reason.
async function clearRateLimitKeys() {
  const keys = await redis.keys("enumerator:ratelimit:*");
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

function siteRateLimitKey(siteId: string) {
  return `enumerator:ratelimit:site:${siteId}`;
}

function ipRateLimitKey(ip: string) {
  return `enumerator:ratelimit:ip:${ip}`;
}

beforeEach(async () => {
  await redis.del(INGEST_QUEUE_KEY);
  await clearRateLimitKeys();
});

afterAll(async () => {
  await redis.del(INGEST_QUEUE_KEY);
  await clearRateLimitKeys();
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

  // T-10 — unknown site ID is dropped: a siteId not present in the site
  // cache must not be enqueued, but still returns 204 like every other
  // outcome (per ADR-008 / CLAUDE.md, every response is 204, so the status
  // assertion alone proves nothing — the queue-length assertion below is the
  // one that actually carries the meaning of this test). Origin still
  // matches and the rest of the body is otherwise valid, so the only
  // possible reason it is dropped is the unrecognised site ID.
  test("does not enqueue a request for a site ID that is not in the site cache", async () => {
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
      },
      body: JSON.stringify({
        ...validBody(),
        siteId: randomUUID(),
      }),
    });

    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    // The meaningful assertion: nothing landed on the queue.
    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-12 — origin mismatch is dropped: siteId is the valid, registered one
  // (process.env.SITE_ID) so this fails the site check for the wrong reason
  // if the origin comparison isn't wired up — the body is otherwise entirely
  // valid, so a mismatched origin belonging to someone else is the only
  // possible reason it is dropped. Every response is 204 regardless (ADR-004),
  // so the status proves nothing here — queue length unchanged is the real
  // assertion.
  test("does not enqueue a request whose origin does not match the site's registered domain", async () => {
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.com",
      },
      body: JSON.stringify(validBody()),
    });

    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    // The meaningful assertion: nothing landed on the queue.
    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-12 (edge case, design.md) — a missing Origin header is treated as a
  // mismatch, not an exemption: a forger who simply omits the header must
  // not get a free pass by skipping the check entirely. siteId is again the
  // valid one, so a passing site check with a queue miss can only be
  // explained by the origin check dropping the request.
  test("does not enqueue a request with no Origin header at all", async () => {
    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(validBody()),
    });

    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    // The meaningful assertion: nothing landed on the queue.
    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-14 — rate limit caps a site, exactly at the boundary. Firing N+1
  // sequential requests against a hosted Redis is impractical (a slow
  // round trip per request), and it also can't isolate "does the limit fire
  // at the right count?" from "did N-1 prior requests happen to succeed?".
  // Seeding the counter directly with `redis.set` and sending exactly one
  // request tests the same property — INCR pushes the seeded count to
  // `limit`, which is still within budget — deterministically and in one
  // round trip, independent of what RATE_LIMIT_PER_SITE is tuned to.
  test("enqueues the request that reaches exactly the per-site limit", async () => {
    const siteLimit = env.RATE_LIMIT_PER_SITE;
    const siteId = process.env.SITE_ID ?? "";
    // One below the limit: this request's INCR lands exactly on the limit,
    // the boundary the limiter must still allow through.
    await redis.set(siteRateLimitKey(siteId), siteLimit - 1);

    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
        "x-forwarded-for": "203.0.113.10",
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

  // T-14 — rate limit caps a site, one past the boundary: seeding the
  // counter to the limit itself means this request's INCR pushes it to
  // `limit + 1`, over budget, and it must be dropped without landing on the
  // queue. Paired with the boundary test above, this proves the limiter
  // refuses exactly the (limit + 1)th request — not "some" requests and not
  // every request (a limiter that dropped everything would also pass a
  // lone over-limit test).
  test("does not enqueue a request once the per-site limit is exceeded", async () => {
    const siteLimit = env.RATE_LIMIT_PER_SITE;
    const siteId = process.env.SITE_ID ?? "";
    await redis.set(siteRateLimitKey(siteId), siteLimit);

    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
        "x-forwarded-for": "203.0.113.11",
      },
      body: JSON.stringify(validBody()),
    });
    const response = await POST(request);
    const responseBody = await response.text();

    expect(response.status).toBe(204);
    expect(responseBody).toBe("");

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-15 — rate limit caps an IP across site IDs.
  //
  // ADR-011 defers the `sites` table (build step 5); today `resolveSite`
  // only recognises the single `env.SITE_ID`, and the site check (step 3)
  // runs *before* the rate limit (step 5) — so a request carrying a second,
  // genuinely unknown site ID never reaches the rate limiter at all, and a
  // literal "two site IDs" test cannot be built honestly yet. This is a
  // deliberately narrower proxy for T-15 pending ADR-011; see report.
  //
  // What these two tests prove instead: the per-IP counter — keyed only on
  // IP, never on site ID — caps at its own boundary independent of the
  // per-site counter (which `beforeEach` clears to zero for every test), the
  // same seed-and-send-one-request technique as the per-site pair above.
  test("enqueues the request that reaches exactly the per-IP limit", async () => {
    const ipLimit = env.RATE_LIMIT_PER_IP;
    const ip = "198.51.100.20";
    await redis.set(ipRateLimitKey(ip), ipLimit - 1);

    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
        "x-forwarded-for": ip,
      },
      body: JSON.stringify(validBody()),
    });
    const response = await POST(request);

    expect(response.status).toBe(204);

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(1);
  });

  test("does not enqueue a request once the per-IP limit is exceeded", async () => {
    const ipLimit = env.RATE_LIMIT_PER_IP;
    const ip = "198.51.100.21";
    await redis.set(ipRateLimitKey(ip), ipLimit);

    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
        "x-forwarded-for": ip,
      },
      body: JSON.stringify(validBody()),
    });
    const response = await POST(request);

    expect(response.status).toBe(204);

    const queueLength = await redis.llen(INGEST_QUEUE_KEY);
    expect(queueLength).toBe(0);
  });

  // T-16 — limit check runs before hashing: an over-limit request must never
  // call the hash function.
  //
  // Spied on `visitorHash`, the real collaborator route.ts calls — not on
  // route.ts itself. Bun resolves a named ESM import through the module's
  // namespace object at each call site (verified separately: spyOn on an
  // export is observed by an unrelated consumer module without touching
  // that consumer), so this proves the actual call was skipped, not just
  // that no queue entry resulted from it.
  test("never calls the hash function once the site's rate limit is exhausted", async () => {
    const siteLimit = env.RATE_LIMIT_PER_SITE;
    const siteId = process.env.SITE_ID ?? "";
    // Seed the site's counter to the limit itself, so this single request's
    // INCR pushes it over budget without needing to fire `siteLimit` prior
    // requests just to reach that state.
    await redis.set(siteRateLimitKey(siteId), siteLimit);

    const hashSpy = spyOn(visitorHashModule, "visitorHash");

    const request = new Request("https://example.com/api/e", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.EXPECTED_ORIGIN ?? "",
        "x-forwarded-for": "203.0.113.30",
      },
      body: JSON.stringify(validBody()),
    });
    const response = await POST(request);

    expect(response.status).toBe(204);
    expect(hashSpy).not.toHaveBeenCalled();

    hashSpy.mockRestore();
  });
});
