import type { Redis } from "ioredis";

// Queue list only — not the companion `:processing` list. See health.test.ts
// for why that split is deliberate, not an oversight.
export async function queueDepth(redis: Redis, queueKey: string): Promise<number> {
  return redis.llen(queueKey);
}
