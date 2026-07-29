import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

// This package's single public entry (see package.json `exports`). Nothing
// outside this package may import from `generated/` directly.
export { PrismaClient } from "../generated/prisma/client";
export type { RawEvent } from "../generated/prisma/client";

// Prisma 7 requires a driver adapter — a bare `new PrismaClient()` will not
// connect. No module-load-time singleton here: reading env at import time
// caused real problems in slice 1 (see implementation.md). Each app builds
// its own instance with its own connection string.
export function createPrismaClient(connectionString: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}
