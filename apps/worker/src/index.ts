// Imported for its side effect: ./env parses and validates the environment at
// import time, so a missing or malformed value kills the process here rather
// than partway through a drain cycle. Nothing is read from it yet — task 15 is
// the first consumer. Do not "clean up" this import; deleting it silently
// removes the boot-time check.
import "./env";

/**
 * Worker entry point.
 *
 * This is a long-lived process, not a run-once invocation — where it runs in
 * production is still undecided (`tech-stack.yaml` -> undecided), but the
 * persistent-loop shape was chosen ahead of that decision (see task 13 in
 * specs/004-buffered-ingest/implementation.md) because task 15's drain() is
 * identical either way; only the caller differs.
 *
 * There is nothing to drain yet — task 15 adds the loop body that calls
 * drain() each cycle. For now the process starts, stays alive, and exits
 * cleanly on SIGINT/SIGTERM.
 */
console.log("worker started");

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

// Nothing keeps the event loop alive on its own yet — task 15's drain loop
// will. Until then, this promise is what makes the process long-lived rather
// than exiting the instant this module finishes evaluating.
await untilShutdown;
