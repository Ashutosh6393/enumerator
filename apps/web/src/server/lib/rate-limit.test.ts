import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { redis } from "./redis";
import { isRequestAllowed } from "./rate-limit";

// Integration test: hits a real (hosted) Redis, per ADR-004's testing seam
// and this spec's CLAUDE.md ("Don't mock Redis"). The 1s commandTimeout in
// lib/redis.ts is production-tuned for the ingest path; raise it here only,
// so a slow round trip across the internet doesn't flake the test.
redis.options.commandTimeout = 5_000;

// Task 9 (module half of T-14/T-15). The route wiring — reading limit/window
// from env, composing the per-site and per-IP keys, and short-circuiting the
// route on a refusal — is task 10's job. This file tests `isRequestAllowed`
// in isolation: does the counter cap correctly, and is a key's counter
// isolated from every other key's.
//
// Chosen semantics: `isRequestAllowed` resolves `true` when the caller is
// ALLOWED to proceed (under or at the limit), and `false` when the caller is
// LIMITED (must be refused). The name is written so a call site reads
// correctly without consulting this comment: `if (!isRequestAllowed(...))
// return refuse()`.
//
// Every key created here is unique per test run (randomUUID) and namespaced
// `enumerator:ratelimit:test:<...>` per the <app>:<domain>:<id> convention in
// redis.ts, so a re-run or a parallel run never inherits another run's count.
const testKeys: string[] = [];

function uniqueKey(): string {
  const key = `enumerator:ratelimit:test:${randomUUID()}`;
  testKeys.push(key);
  return key;
}

afterAll(async () => {
  if (testKeys.length > 0) {
    await redis.del(...testKeys);
  }
  // Do not disconnect: `redis` is a process-wide singleton (see
  // server/lib/redis.ts) shared with every other test file. Disconnecting
  // here kills the connection for whichever Redis-using file runs after
  // this one in the same `bun test` process.
});

describe("isRequestAllowed", () => {
  test("allows every request while the count stays under the limit", async () => {
    const key = uniqueKey();

    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
  });

  test("allows the Nth request, exactly at the limit", async () => {
    const key = uniqueKey();

    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
  });

  // T-14 (module half) — rate limit caps a site: N+1 requests against one key
  // → the (N+1)th is refused. The route test (task 10) proves the (N+1)th
  // event is not enqueued; this proves the counter that decision is based on
  // actually flips at the right count.
  test("refuses the request once the limit is exceeded", async () => {
    const key = uniqueKey();

    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
    expect(await isRequestAllowed(key, 3, 60)).toBe(true);
    expect(await isRequestAllowed(key, 3, 60)).toBe(false);
  });

  // Key isolation — two different keys never share a counter. This is the
  // property that makes per-site and per-IP limiting independent: exhausting
  // one site's counter must not touch another site's.
  test("does not share a counter between two different keys", async () => {
    const keyA = uniqueKey();
    const keyB = uniqueKey();

    expect(await isRequestAllowed(keyA, 2, 60)).toBe(true);
    expect(await isRequestAllowed(keyA, 2, 60)).toBe(true);
    // keyA is now at its limit and would refuse a third call.
    expect(await isRequestAllowed(keyA, 2, 60)).toBe(false);

    // keyB has never been touched, so it starts fresh regardless of keyA's state.
    expect(await isRequestAllowed(keyB, 2, 60)).toBe(true);
    expect(await isRequestAllowed(keyB, 2, 60)).toBe(true);
  });

  // T-15 (module half) — rate limit caps an IP across site IDs: the property
  // T-15 names is that one IP hitting two different site IDs still shares a
  // single counter. Key composition (e.g. `ratelimit:ip:<ip>` vs
  // `ratelimit:site:<siteId>`) is task 10's job — what this module must
  // guarantee is that calling it repeatedly with the *same* key, regardless
  // of which site ID the caller was servicing, accumulates on one counter and
  // refuses the (N+1)th call. This models "one IP, two site IDs" by using one
  // shared key for calls interleaved as if for site A and site B.
  test("treats the same key as one shared counter no matter which caller uses it", async () => {
    const sharedIpKey = uniqueKey();

    // Two events "for site A" against the shared IP key.
    expect(await isRequestAllowed(sharedIpKey, 3, 60)).toBe(true);
    expect(await isRequestAllowed(sharedIpKey, 3, 60)).toBe(true);
    // One event "for site B" against the same shared IP key — the limit is
    // per IP, so it counts against the same budget.
    expect(await isRequestAllowed(sharedIpKey, 3, 60)).toBe(true);
    // The IP has now made 3 requests total across two site IDs; the 4th must
    // be refused regardless of which site ID it targets.
    expect(await isRequestAllowed(sharedIpKey, 3, 60)).toBe(false);
  });

  // Without a TTL the key never expires and the counter never resets, so the
  // window would cap a caller forever after their first burst.
  test("sets an expiry on the key when the first request creates it", async () => {
    const key = uniqueKey();

    await isRequestAllowed(key, 5, 60);

    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });
});
