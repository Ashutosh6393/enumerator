import { createPrismaClient } from "@enumerator/db";
import { INGEST_QUEUE_KEY } from "@enumerator/shared/queue";
import Redis from "ioredis";
import { drain, recoverProcessing } from "./drain";
// env parses and validates the environment at import time, so a missing or
// malformed value kills the process here rather than partway through a drain
// cycle.
import { env } from "./env";
import { queueDepth } from "./health";
import { retryDelayMs } from "./retry-delay";

/**
 * Worker entry point.
 *
 * Runs as a persistent Fly Machine (ADR-016, `tech-stack.yaml` v6). Both
 * SIGINT and SIGTERM are handled because they are two separate paths, not an
 * escalation chain: a machine stop sends `kill_signal` (SIGTERM by default)
 * and then SIGKILL after `kill_timeout`, while `fly machine stop` sends
 * SIGINT. Whichever arrives, the handler below has to catch it.
 *
 * Both only work if this process is PID 1 or is `exec`d into. Behind a shell
 * the signal reaches the shell and the shutdown below is silently dead.
 */
console.log("worker started");

// No latency requirement on analytics ingest (design.md -> Environment), so a
// fixed poll interval needs no configurability. Kept as one constant rather
// than a magic number in the loop below.
const POLL_INTERVAL_MS = 1000;

const redis = new Redis(env.REDIS_URL);
const prisma = createPrismaClient(env.DATABASE_URL);

let shuttingDown = false;
let resolveShutdown: () => void;
const untilShutdown = new Promise<void>((resolve) => {
  resolveShutdown = resolve;
});

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`worker received ${signal}, shutting down`);
  resolveShutdown();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Recover once, before the first drain cycle: a prior crash can leave
// entries stranded on the processing list (see drain.ts), and nothing else
// puts them back on the queue.
const recoveredCount = await recoverProcessing(redis, INGEST_QUEUE_KEY);
console.log(`worker recovered ${recoveredCount} entries from a prior processing list`);

// drain() is always awaited in full: racing it against shutdown would
// abandon an in-flight cycle mid-insert, defeating the point of handling the
// signal at all. The race moves to the *idle sleep* instead, so a worker
// sitting on an empty queue still shuts down promptly rather than blocking
// for up to POLL_INTERVAL_MS or the current retry delay.
//
// consecutiveFailures lives here, in memory, for the lifetime of the loop —
// ADR-016 rejected persisting it to Redis or Postgres, since that would give
// the worker state it does not otherwise need. A successful cycle resets it;
// a failed one grows the wait via retryDelayMs (task 17) instead of the
// normal poll interval. The entries a failed cycle left on the processing
// list stay there — recoverProcessing() only runs once, at boot, so a still-
// failing cycle never re-queues them mid-outage.
let consecutiveFailures = 0;
// ponytail: this is a log line, not a metric — logging every cycle would
// bury the failure lines task 17 added under a repeated depth on an idle
// queue, but logging only on change goes silent for a queue holding steady
// at a non-zero depth, which looks healthy by omission. Unconditional every
// Nth cycle instead: at the 1s poll interval that's ~30s, quiet enough not
// to drown failures, and a real backlog still shows up within half a
// minute. Upgrade to a real destination once observability is decided
// (design.md "Out of scope").
const DEPTH_LOG_EVERY_N_CYCLES = 30;
let cycleCount = 0;
while (!shuttingDown) {
  let delayMs = POLL_INTERVAL_MS;
  try {
    await drain(redis, prisma, INGEST_QUEUE_KEY);
    consecutiveFailures = 0;
    cycleCount++;
    if (cycleCount % DEPTH_LOG_EVERY_N_CYCLES === 0) {
      const depth = await queueDepth(redis, INGEST_QUEUE_KEY);
      console.log(`worker queue depth: ${depth}`);
    }
  } catch (error) {
    consecutiveFailures++;
    delayMs = retryDelayMs(consecutiveFailures);
    // Message only, never the error object: it can carry a connection
    // string, and a failed drain() can also carry a payload-shaped cause
    // (security.md, slice 1's route precedent).
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `worker drain cycle failed (${consecutiveFailures} in a row): ${message} — retrying in ${delayMs}ms`,
    );
  }
  if (shuttingDown) break;
  await Promise.race([Bun.sleep(delayMs), untilShutdown]);
}

await prisma.$disconnect();
redis.disconnect();
