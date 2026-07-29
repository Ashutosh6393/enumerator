/**
 * Redis key names for the ingest buffer (ADR-004).
 *
 * These live in `packages/shared` because they are a contract between two
 * processes that never import each other: `apps/web`'s ingest route RPUSHes
 * onto the queue list, and `apps/worker`'s drain LMOVEs off it. A copy in each
 * app would let the two drift silently — the worker's own tests would keep
 * passing against the worker's own constant while production ingest wrote to a
 * list nothing drained.
 *
 * Namespace is `<app>:<domain>:<id>` — tech-stack.yaml → cache_kv_pubsub.
 */
export const INGEST_QUEUE_KEY = "enumerator:ingest:queue";
