import { redis } from "./redis";

/**
 * Fixed-window counter over the shared Redis client. `EXPIRE ... NX` (not a
 * plain `EXPIRE`) sets the TTL only on the call that creates the key — a
 * plain `EXPIRE` re-armed on every increment would slide the window forward
 * with each request and the counter would never reset. INCR and EXPIRE run
 * in one pipeline so a window is never left without a TTL between the two
 * round trips.
 *
 * Key composition is the caller's job: this function trusts `key` as already
 * namespaced and never inspects or logs it.
 */
export async function isRequestAllowed(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const results = await redis
    .multi()
    .incr(key)
    .expire(key, windowSeconds, "NX")
    .exec();

  if (!results) {
    throw new Error("rate-limit: pipeline returned no results");
  }

  const incrResult = results[0];
  if (!incrResult) {
    throw new Error("rate-limit: pipeline missing INCR result");
  }

  const [incrError, count] = incrResult;
  if (incrError) {
    throw incrError;
  }

  return typeof count === "number" && count <= limit;
}
