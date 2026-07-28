// Enforces ADR-005's rule for `apps/web/src/app/api/e/route.ts`: the ingest
// route must stay a "layer of one" and never reach Prisma, `packages/db`,
// Better Auth, or the app's controllers/services/repository. That rule is
// what keeps extracting ingest into its own service a copy-and-URL-change
// instead of a rewrite (ADR-005, "Testing seams").
//
// This is a deny-list, not an allowlist, by deliberate decision
// (specs/004-buffered-ingest/CLAUDE.md, "The ingest route is exempt from the
// layering rule", settled 2026-07-29). An allowlist has to be edited every
// time the route legitimately grows a new sibling import, and a tripwire
// edited on every bump stops being a tripwire. The deny-list only fires on
// the imports that actually make extraction expensive: the database, auth,
// and the app's inner layers.
//
// The entry file is read as source text and never imported or executed —
// `route.ts` parses env (and may need secrets) at import time, which this
// checker must not depend on.
//
// Alias resolution: a specifier like "@/src/server/repository/users" is
// resolved by finding the nearest `tsconfig.json` above the importing file
// and reading `compilerOptions.baseUrl` + `compilerOptions.paths`, then
// routed through the exact same directory-pattern check and file-resolve-
// and-recurse logic used for relative imports (`checkAndVisit`) — an alias
// is not just pattern-matched, the file it points at is opened and its own
// imports are followed too.
//
// What this does NOT do, on purpose (proportional to what this repo's
// tsconfigs actually use):
// - Only a single `"key/*": ["target/*"]` wildcard mapping per `paths` entry
//   is supported. Multiple fallback targets in the array are ignored.
// - `extends` chains are not walked — `baseUrl`/`paths` must be declared
//   directly in the tsconfig that's found.
// - No `node_modules/@types` resolution, no full TypeScript module
//   resolution algorithm.
// - If a file has no tsconfig.json anywhere above it, aliased-looking
//   specifiers are left unresolved (same as any other non-relative,
//   non-denied package import: not followed).

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type Violation = { file: string; forbiddenImport: string };

const FORBIDDEN_PACKAGES = ["@prisma/client", "prisma", "better-auth", "@enumerator/db"];

// Matches directory segments, not substrings, so e.g. "src/server/controllers2"
// doesn't false-positive.
const FORBIDDEN_PATH_PATTERN =
  /[/\\]packages[/\\]db(?:[/\\]|$)|[/\\]src[/\\]server[/\\](controllers|services|repository)(?:[/\\]|$)/;

// Catches `import x from "y"`, `import { a } from "y"`, and `export ... from "y"`.
const FROM_CLAUSE_PATTERN = /\bfrom\s+["']([^"']+)["']/g;
// Catches bare side-effect imports: `import "y";`
const BARE_IMPORT_PATTERN = /^\s*import\s*["']([^"']+)["']/gm;

function extractImportSpecifiers(sourceText: string): string[] {
  const specifiers: string[] = [];
  for (const match of sourceText.matchAll(FROM_CLAUSE_PATTERN)) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  for (const match of sourceText.matchAll(BARE_IMPORT_PATTERN)) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

// Resolves a relative specifier to an actual file on disk, trying the usual
// TypeScript extension/index fallbacks. Returns undefined if nothing exists
// (e.g. a path that resolves into a package that hasn't been scaffolded yet
// but is still forbidden by directory pattern, checked separately).
function resolveToExistingFile(basePath: string): string | undefined {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    join(basePath, "index.ts"),
    join(basePath, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

// Strips `//` line comments and `/* */` block comments from JSONC, tracking
// string state so a `//` inside a string (e.g. `"$schema": "https://..."`)
// is left untouched.
function stripJsonComments(source: string): string {
  let result = "";
  let inString = false;
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (inString) {
      result += char;
      if (char === "\\" && i + 1 < source.length) {
        // Copy the escaped character as-is; don't let it terminate the string.
        result += source[i + 1];
        i += 2;
        continue;
      }
      if (char === '"') inString = false;
      i++;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      i++;
      continue;
    }
    if (char === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    result += char;
    i++;
  }
  return result;
}

// A single `"prefix*suffix": ["targetPrefix*targetSuffix"]` mapping. This is
// the only `paths` shape this checker supports — see the module comment.
type PathMapping = {
  keyPrefix: string;
  keySuffix: string;
  targetPrefix: string;
  targetSuffix: string;
};

type ResolvedTsconfig = { baseUrlAbs: string; mappings: PathMapping[] };

function parseSingleWildcardMapping(key: string, targets: unknown): PathMapping | undefined {
  if (!Array.isArray(targets) || targets.length !== 1) return undefined;
  const target: unknown = targets[0];
  if (typeof target !== "string") return undefined;

  const keyStar = key.indexOf("*");
  if (keyStar === -1 || key.indexOf("*", keyStar + 1) !== -1) return undefined;
  const targetStar = target.indexOf("*");
  if (targetStar === -1 || target.indexOf("*", targetStar + 1) !== -1) return undefined;

  return {
    keyPrefix: key.slice(0, keyStar),
    keySuffix: key.slice(keyStar + 1),
    targetPrefix: target.slice(0, targetStar),
    targetSuffix: target.slice(targetStar + 1),
  };
}

const tsconfigCache = new Map<string, ResolvedTsconfig | undefined>();
const nearestTsconfigCache = new Map<string, string | undefined>();

function findNearestTsconfig(startDir: string): string | undefined {
  if (nearestTsconfigCache.has(startDir)) return nearestTsconfigCache.get(startDir);

  let dir = startDir;
  let found: string | undefined;
  while (true) {
    const candidate = join(dir, "tsconfig.json");
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      found = candidate;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  nearestTsconfigCache.set(startDir, found);
  return found;
}

function loadTsconfig(tsconfigPath: string): ResolvedTsconfig | undefined {
  if (tsconfigCache.has(tsconfigPath)) return tsconfigCache.get(tsconfigPath);

  const result = ((): ResolvedTsconfig | undefined => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonComments(readFileSync(tsconfigPath, "utf8")));
    } catch {
      return undefined;
    }
    if (typeof parsed !== "object" || parsed === null) return undefined;

    const compilerOptions = (parsed as Record<string, unknown>).compilerOptions;
    if (typeof compilerOptions !== "object" || compilerOptions === null) return undefined;
    const options = compilerOptions as Record<string, unknown>;

    const baseUrl = options.baseUrl;
    const paths = options.paths;
    if (typeof baseUrl !== "string" || typeof paths !== "object" || paths === null) {
      return undefined;
    }

    const baseUrlAbs = resolve(dirname(tsconfigPath), baseUrl);
    const mappings: PathMapping[] = [];
    for (const [key, targets] of Object.entries(paths as Record<string, unknown>)) {
      const mapping = parseSingleWildcardMapping(key, targets);
      if (mapping !== undefined) mappings.push(mapping);
    }
    return { baseUrlAbs, mappings };
  })();

  tsconfigCache.set(tsconfigPath, result);
  return result;
}

// Resolves an aliased specifier (e.g. "@/src/server/repository/users") to an
// absolute base path using the nearest tsconfig's baseUrl + paths. Returns
// undefined if no tsconfig is found, it declares no usable baseUrl/paths, or
// none of its mappings match — in all of those cases the specifier is left
// unresolved, same as any other non-relative import this checker doesn't
// follow.
function resolveAliasedSpecifier(filePath: string, specifier: string): string | undefined {
  const tsconfigPath = findNearestTsconfig(dirname(filePath));
  if (tsconfigPath === undefined) return undefined;

  const tsconfig = loadTsconfig(tsconfigPath);
  if (tsconfig === undefined) return undefined;

  for (const mapping of tsconfig.mappings) {
    if (!specifier.startsWith(mapping.keyPrefix) || !specifier.endsWith(mapping.keySuffix)) {
      continue;
    }
    const middleEnd = specifier.length - mapping.keySuffix.length;
    if (middleEnd < mapping.keyPrefix.length) continue;
    const middle = specifier.slice(mapping.keyPrefix.length, middleEnd);
    const targetRelative = mapping.targetPrefix + middle + mapping.targetSuffix;
    return resolve(tsconfig.baseUrlAbs, targetRelative);
  }
  return undefined;
}

export function findForbiddenImports(entryFilePath: string): Violation[] {
  const violations: Violation[] = [];
  const visited = new Set<string>();

  function visit(filePath: string): void {
    if (visited.has(filePath)) return;
    visited.add(filePath);
    if (!existsSync(filePath)) return;

    const sourceText = readFileSync(filePath, "utf8");
    const specifiers = extractImportSpecifiers(sourceText);

    // Shared by relative and resolved-alias specifiers: check the forbidden
    // directory pattern first, then resolve to a real file and recurse into
    // it, so an alias is followed exactly the way a relative import is.
    function checkAndVisit(basePath: string, specifier: string): void {
      if (FORBIDDEN_PATH_PATTERN.test(basePath)) {
        violations.push({ file: filePath, forbiddenImport: specifier });
        return;
      }
      const resolvedFile = resolveToExistingFile(basePath);
      if (resolvedFile !== undefined) {
        visit(resolvedFile);
      }
    }

    for (const specifier of specifiers) {
      if (isRelativeSpecifier(specifier)) {
        checkAndVisit(resolve(dirname(filePath), specifier), specifier);
      } else if (FORBIDDEN_PACKAGES.includes(specifier)) {
        violations.push({ file: filePath, forbiddenImport: specifier });
      } else {
        const aliasedBasePath = resolveAliasedSpecifier(filePath, specifier);
        if (aliasedBasePath !== undefined) {
          checkAndVisit(aliasedBasePath, specifier);
        }
        // Otherwise: a non-relative, non-denied, non-aliasable specifier —
        // a package import resolved through node_modules, not followed.
      }
    }
  }

  visit(entryFilePath);
  return violations;
}

if (import.meta.main) {
  const routePath = resolve(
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
  const violations = findForbiddenImports(routePath);

  if (violations.length === 0) {
    console.log("check-ingest-imports: clean — no forbidden imports found.");
    process.exit(0);
  }

  console.error("check-ingest-imports: forbidden imports found in the ingest route's graph:");
  for (const violation of violations) {
    console.error(`  ${violation.file} imports "${violation.forbiddenImport}"`);
  }
  process.exit(1);
}
