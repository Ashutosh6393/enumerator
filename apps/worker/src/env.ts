import { z } from "zod";

/**
 * Worker environment, parsed once at import time so a missing or malformed
 * value fails the process at boot rather than partway through a drain cycle.
 *
 * Non-responsibilities: this module does not read `.env` files (Bun already
 * loads them) and it never logs a parsed value.
 */
const EnvSchema = z.object({
  // Pooled Neon connection string — this is the app runtime, not a migration.
  // `tech-stack.yaml` -> database.rules: pooled for the app, direct for migrations.
  DATABASE_URL: z.string().min(1),

  // Same Redis instance the ingest route pushes onto (ADR-004). The worker
  // drains the queue list this connects to.
  REDIS_URL: z.string().min(1),
});

export const env = EnvSchema.parse(process.env);
