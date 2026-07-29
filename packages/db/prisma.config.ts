import "dotenv/config";
import { defineConfig, env } from "prisma/config";

// Prisma 7 removed the `url` / `directUrl` fields from schema.prisma. The CLI reads
// the connection string from here instead.
//
// Migrations use the DIRECT (unpooled) string: Neon's pooler rejects the statements a
// migration runs, and `migrate dev` additionally needs CREATE DATABASE for its shadow
// database. The pooled string is for the app at runtime — see src/client.ts.
// `PRISMA_TARGET=test` points the CLI at the Neon test branch instead of dev, so the
// same migrations can be applied to both. Set it as a shell variable, never a value:
// the strings themselves stay in .env and are never passed on a command line.
const target = process.env.PRISMA_TARGET === "test" ? "TEST_DATABASE_URL" : "DIRECT_URL";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: env(target),
  },
});
