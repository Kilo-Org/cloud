'use strict';

const fs = require('node:fs');

// Explicit leading-comment pragma for tests that reach Postgres indirectly through a
// production helper without referencing test-utils or drizzle directly.
const EXPLICIT_DB_PRAGMA_RE = /(?:^|\n)\s*(?:\/\/|\/\*)\s*@jest-needs-db\b/;

// Explicit pragma for tests that create and own their Postgres databases (for example the
// KFactory suites that connect to loopback Postgres and create their own factory_* databases).
// They never use the worker-cloned cloud database.
const OWN_POSTGRES_PRAGMA_RE = /(?:^|\n)\s*(?:\/\/|\/\*)\s*@jest-own-postgres\b/;

// Path-level DB indicators: integration tests, packages/db suites, and GitHub adapter
// DB-backed tests.
const DB_PATH_RE =
  /(?:\.integration(?:\.test)?\.[cm]?[jt]sx?$|(?:^|\/)packages\/db\/src\/|(?:^|\/)apps\/web\/src\/lib\/integrations\/platforms\/github\/(?:adapter(?:\.[^./]+)*|fetch-pull-request-review-decision)\.test\.[cm]?[jt]sx?$)/;

// Direct DB helper/module references in test source (strictly linear regex, no quote backtracking).
const DB_HELPER_RE =
  /(?:cleanupDbForTest|provisionTestPartitions|createTestUser|createTestOrg(?:anization)?|createTestApiKey|insertTestUser|tests\/test-utils|\/test-utils['"]|tests\/helpers\/(?:user|organization|ai-gateway)\.helper)/;

// Match runtime module imports/requires (excluding runtime-erased `import type` statements
// and quoted string fixtures such as those inside template-db.test.ts).
const STATIC_DRIZZLE_IMPORT_RE =
  /(?:^|\n)\s*import\b[^;'"`]*['"]@kilocode\/web-shared\/lib\/drizzle['"]/g;
const DYNAMIC_DRIZZLE_IMPORT_RE =
  /(?<!['"])(?:import|require)\(\s*['"]@kilocode\/web-shared\/lib\/drizzle['"]/;
const DRIZZLE_MOCK_RE = /(?:^|\n)\s*jest\.mock\(\s*['"]@kilocode\/web-shared\/lib\/drizzle['"]/;
const DRIZZLE_PARTIAL_MOCK_RE =
  /requireActual[^(]*\(\s*['"]@kilocode\/web-shared\/lib\/drizzle['"]/;

function hasRuntimeDrizzleImport(source) {
  if (DYNAMIC_DRIZZLE_IMPORT_RE.test(source)) return true;
  for (const match of source.matchAll(STATIC_DRIZZLE_IMPORT_RE)) {
    if (!/^\s*import\s+type\b/.test(match[0])) return true;
  }
  return false;
}

// Pure-content cache keyed by absolute path within one Jest process.
const cache = new Map();

function classifyTestFile(testPath) {
  if (!testPath) return { db: true, ownPostgres: false };
  const normalized = testPath.replace(/\\/g, '/');
  if (cache.has(normalized)) return cache.get(normalized);

  if (DB_PATH_RE.test(normalized)) {
    const result = { db: true, ownPostgres: false };
    cache.set(normalized, result);
    return result;
  }

  let source;
  try {
    source = fs.readFileSync(testPath, 'utf8');
  } catch {
    // Non-existent synthetic path (e.g. timing-sequencer unit test fixtures): fall back to path.
    const result = { db: false, ownPostgres: false };
    cache.set(normalized, result);
    return result;
  }

  const needsDb =
    EXPLICIT_DB_PRAGMA_RE.test(source) ||
    DB_HELPER_RE.test(source) ||
    (hasRuntimeDrizzleImport(source) &&
      (!DRIZZLE_MOCK_RE.test(source) || DRIZZLE_PARTIAL_MOCK_RE.test(source)));

  const result = {
    db: needsDb,
    ownPostgres: !needsDb && OWN_POSTGRES_PRAGMA_RE.test(source),
  };
  cache.set(normalized, result);
  return result;
}

/**
 * Determine whether a Jest test file requires a cloned Postgres worker database.
 * Returns `true` when `testPath` is omitted, and classifies synthetic/unreadable paths
 * (e.g. unit tests of timing-sequencer.cjs) by path pattern alone.
 */
function isDbTestFile(testPath) {
  return classifyTestFile(testPath).db;
}

/**
 * Determine whether a non-worker-DB test file creates and owns its own PostgreSQL databases.
 * Only files that do not need the cloned worker database and declare `// @jest-own-postgres`
 * qualify, so the worker setup can skip cloning while still failing closed on cloud DB access.
 */
function usesOwnPostgres(testPath) {
  return classifyTestFile(testPath).ownPostgres;
}

module.exports = {
  isDbTestFile,
  usesOwnPostgres,
  DB_PATH_RE,
  EXPLICIT_DB_PRAGMA_RE,
  OWN_POSTGRES_PRAGMA_RE,
};
