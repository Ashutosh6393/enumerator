import Redis from "ioredis";
import { env } from "./env";

/**
 * The one Redis client for apps/web (ADR-014, tech-stack.yaml → cache_kv_pubsub).
 * Do not construct clients ad hoc anywhere else.
 *
 * Every timeout here exists to satisfy one ADR-004 constraint: Redis being
 * down must fail fast on the ingest path and must never hold a browser
 * request open. A visitor has already moved on by the time a retry could
 * help, so waiting on Redis buys nothing and costs the customer's page.
 */
function createClient(): Redis {
  const client = new Redis(env.REDIS_URL, {
    connectTimeout: 1_000,
    // The hard ceiling on the ingest path. Without it a half-open connection
    // holds the request for as long as the socket stays up.
    commandTimeout: 1_000,
    maxRetriesPerRequest: 1,
    // Do not dial during `next build`, which imports this module.
    lazyConnect: true,
    retryStrategy: (attempt) =>
      attempt > 3 ? null : Math.min(attempt * 200, 1_000),
  });

  // ioredis emits 'error' on every failed reconnect. Unhandled, that is an
  // uncaught exception and the web server dies because Redis blinked.
  client.on("error", (error: Error) => {
    console.error("[redis]", error.message);
  });

  return client;
}

// `next dev` re-imports this module on every edit, and each import would open
// another connection until the server hits the provider's connection cap.
const globalForRedis = globalThis as { redis?: Redis };

export const redis = globalForRedis.redis ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForRedis.redis = redis;
}

// Re-exported so existing importers in this app keep their import path. The
// name itself is owned by `packages/shared` — apps/worker drains the same list
// and the two must never drift apart.
export { INGEST_QUEUE_KEY } from "@enumerator/shared/queue";
