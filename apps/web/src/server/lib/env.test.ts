import { describe, expect, test } from "bun:test";
import path from "node:path";

// env.ts calls EnvSchema.parse(process.env) at import time, so a bad value
// can only be observed by importing it in a fresh subprocess.
const webDir = path.resolve(import.meta.dir, "../../..");

function importEnvIn(overrides: Record<string, string>) {
  return Bun.spawnSync({
    cmd: ["bun", "-e", "import('./src/server/lib/env.ts')"],
    cwd: webDir,
    env: { ...process.env, ...overrides },
  });
}

describe("env", () => {
  // The bug: a bare domain passes today's z.string().min(1) check, then
  // makes `new URL()` throw at request time instead of at boot.
  test("exits non-zero at boot when EXPECTED_ORIGIN has no scheme", () => {
    const result = importEnvIn({ EXPECTED_ORIGIN: "example.com" });
    expect(result.exitCode).not.toBe(0);
  });

  // Proves the schema isn't just rejecting everything — the real configured
  // value (loaded from apps/web/.env) still boots cleanly.
  test("boots cleanly with the configured EXPECTED_ORIGIN", () => {
    const result = importEnvIn({});
    expect(result.exitCode).toBe(0);
  });
});
