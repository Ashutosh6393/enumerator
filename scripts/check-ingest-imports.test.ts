// Tests for the ingest-route import checker (task 11, specs/004-buffered-ingest).
//
// The checker walks the ingest route's *relative* import graph, transitively,
// and reports any file that imports something off the deny-list:
// - @prisma/client, "prisma", or anything from packages/db / @enumerator/db
// - better-auth
// - anything under src/server/{controllers,services,repository}
//
// specs/004-buffered-ingest/CLAUDE.md ("The ingest route is exempt from the
// layering rule") settles this as a deny-list, not the old four-item
// allowlist — see that section for why.
//
// Seam under test: `findForbiddenImports(entryFilePath: string): Violation[]`,
// a pure function that reads and parses source text (never executes it), so
// this file must never import route.ts itself — only pass its path in.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findForbiddenImports } from "./check-ingest-imports";

const REAL_ROUTE_PATH = join(
  import.meta.dir,
  "..",
  "apps",
  "web",
  "src",
  "app",
  "api",
  "e",
  "route.ts",
);

describe("findForbiddenImports", () => {
  test("the real ingest route has no forbidden imports today", () => {
    // Regression guard: this must keep passing as the route evolves, and it
    // proves the checker doesn't just reject everything it's pointed at.
    const violations = findForbiddenImports(REAL_ROUTE_PATH);

    expect(violations).toEqual([]);
  });

  describe("with fixture files", () => {
    let fixtureDir: string;

    beforeAll(() => {
      fixtureDir = mkdtempSync(join(tmpdir(), "ingest-import-check-"));
    });

    afterAll(() => {
      rmSync(fixtureDir, { recursive: true, force: true });
    });

    test("reports a direct forbidden import", () => {
      const entryPath = join(fixtureDir, "direct-violation.ts");
      writeFileSync(
        entryPath,
        [
          'import { PrismaClient } from "@prisma/client";',
          "",
          "export const client = new PrismaClient();",
          "",
        ].join("\n"),
      );

      const violations = findForbiddenImports(entryPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.file).toBe(entryPath);
      expect(violations[0]?.forbiddenImport).toBe("@prisma/client");
    });

    test("reports a transitive forbidden import reached through a clean-looking sibling", () => {
      // entry -> helper -> better-auth. The entry file itself imports nothing
      // forbidden; only following the graph one level deeper catches this.
      const entryPath = join(fixtureDir, "transitive-entry.ts");
      const helperPath = join(fixtureDir, "transitive-helper.ts");

      writeFileSync(
        entryPath,
        [
          'import { helper } from "./transitive-helper";',
          "",
          "export { helper };",
          "",
        ].join("\n"),
      );
      writeFileSync(
        helperPath,
        [
          'import { auth } from "better-auth";',
          "",
          "export const helper = auth;",
          "",
        ].join("\n"),
      );

      const violations = findForbiddenImports(entryPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.file).toBe(helperPath);
      expect(violations[0]?.forbiddenImport).toBe("better-auth");
    });

    // Gap 2 (VERIFY, task 11b): FORBIDDEN_PATH_PATTERN's directory branch
    // (packages/db, src/server/{controllers,services,repository}) was until
    // now only exercised indirectly, by the real-route guard proving the
    // pattern *doesn't* fire. These two prove it *does* fire, on a plain
    // relative import, independent of anything alias-related.
    test("reports a relative import into a forbidden repository directory", () => {
      const entryPath = join(fixtureDir, "relative-repository-violation.ts");
      const forbiddenSpecifier = "../src/server/repository/users";
      writeFileSync(
        entryPath,
        [
          `import { findUser } from "${forbiddenSpecifier}";`,
          "",
          "export { findUser };",
          "",
        ].join("\n"),
      );

      const violations = findForbiddenImports(entryPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.file).toBe(entryPath);
      expect(violations[0]?.forbiddenImport).toBe(forbiddenSpecifier);
    });

    test("reports a relative import into packages/db", () => {
      const entryPath = join(fixtureDir, "relative-packages-db-violation.ts");
      const forbiddenSpecifier = "../../packages/db/client";
      writeFileSync(
        entryPath,
        [
          `import { db } from "${forbiddenSpecifier}";`,
          "",
          "export { db };",
          "",
        ].join("\n"),
      );

      const violations = findForbiddenImports(entryPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.file).toBe(entryPath);
      expect(violations[0]?.forbiddenImport).toBe(forbiddenSpecifier);
    });
  });

  // Gap 1 (VERIFY, task 11b): apps/web/tsconfig.json maps "@/*" to "./*".
  // The checker only treats "./" and "../" as relative, so a "@/"-aliased
  // import into a forbidden layer is neither pattern-matched nor followed.
  // These fixtures get their own tsconfig.json so the checker must actually
  // discover it (nearest tsconfig walking up from the entry file), not rely
  // on a hard-coded alias map.
  describe("with an aliased fixture (@/* via tsconfig)", () => {
    let fixtureDir: string;
    let aliasDir: string;

    beforeAll(() => {
      fixtureDir = mkdtempSync(join(tmpdir(), "ingest-import-check-alias-"));
      aliasDir = join(fixtureDir, "alias-fixture");
      mkdirSync(join(aliasDir, "lib"), { recursive: true });

      // JSONC: a real comment, same trap turbo.json already has in this repo.
      writeFileSync(
        join(aliasDir, "tsconfig.json"),
        [
          "{",
          "  // baseUrl + paths mirror apps/web/tsconfig.json's @/* alias.",
          '  "compilerOptions": {',
          '    "baseUrl": ".",',
          '    "paths": {',
          '      "@/*": ["./*"]',
          "    }",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });

    afterAll(() => {
      rmSync(fixtureDir, { recursive: true, force: true });
    });

    test("reports an aliased import directly into a forbidden repository directory", () => {
      const entryPath = join(aliasDir, "direct-alias-violation.ts");
      const forbiddenSpecifier = "@/src/server/repository/foo";
      writeFileSync(
        entryPath,
        [
          `import { getFoo } from "${forbiddenSpecifier}";`,
          "",
          "export { getFoo };",
          "",
        ].join("\n"),
      );

      const violations = findForbiddenImports(entryPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.file).toBe(entryPath);
      expect(violations[0]?.forbiddenImport).toBe(forbiddenSpecifier);
    });

    test("follows an aliased import to a clean-looking file that itself imports @prisma/client", () => {
      // entry --@/lib/clean-helper--> lib/clean-helper.ts --@prisma/client-->
      // Neither the entry's specifier string nor the helper's path look
      // forbidden; only resolving the alias to a real file and then reading
      // *its* imports catches this. A checker that just regex-matches the
      // aliased specifier against the deny-list would pass the previous test
      // and fail this one.
      const entryPath = join(aliasDir, "alias-transitive-entry.ts");
      const helperPath = join(aliasDir, "lib", "clean-helper.ts");

      writeFileSync(
        entryPath,
        [
          'import { client } from "@/lib/clean-helper";',
          "",
          "export { client };",
          "",
        ].join("\n"),
      );
      writeFileSync(
        helperPath,
        [
          'import { PrismaClient } from "@prisma/client";',
          "",
          "export const client = new PrismaClient();",
          "",
        ].join("\n"),
      );

      const violations = findForbiddenImports(entryPath);

      expect(violations).toHaveLength(1);
      expect(violations[0]?.file).toBe(helperPath);
      expect(violations[0]?.forbiddenImport).toBe("@prisma/client");
    });
  });
});
