/**
 * Universal zero-downtime concurrent-index migration guard for `@kilocode/db`.
 *
 * Replaces per-migration copy-pasted index-migration suites with two repo-wide
 * invariants that cover every existing and future concurrent index migration:
 *   1. Every migration at idx >= 480 that uses `CONCURRENTLY` runs every
 *      `CREATE [UNIQUE] INDEX CONCURRENTLY` outside Drizzle's implicit
 *      transaction (`COMMIT;` .. `BEGIN;`), with `SET statement_timeout = 0;`
 *      and `SET lock_timeout = 0;` active, without `IF NOT EXISTS` (which
 *      would silently skip an `INVALID` index left by an aborted build), and
 *      immediately preceded by a separate `DROP INDEX CONCURRENTLY IF EXISTS`
 *      statement for the same (optionally schema-qualified) index name, with
 *      no write-blocking `CREATE/DROP INDEX` statements.
 *   2. `schema.ts` has zero pending diff against the latest generated snapshot.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const META_DIR = path.join(MIGRATIONS_DIR, 'meta');
const CONCURRENT_GUARD_START_IDX = 480;

// Legacy / reviewed exceptions (allowed, never required):
// - 591 predates trailing-BEGIN enforcement.
// - 562 uses the documented partitioned-parent attach pattern (packages/db/AGENTS.md
//   "Partitioned tables"): concurrent builds on every partition followed by a
//   reviewed plain parent CREATE INDEX inside a guarded DO block.
const LEGACY_MISSING_TRAILING_BEGIN = new Set([591]);
const REVIEWED_PARTITION_PARENT_MIGRATIONS = new Set([562]);

type JournalEntry = { idx: number; when: number; tag: string };

function readJournalEntries(): JournalEntry[] {
  const journal = JSON.parse(fs.readFileSync(path.join(META_DIR, '_journal.json'), 'utf-8')) as {
    entries: JournalEntry[];
  };
  return journal.entries;
}

function stripSqlStringLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

function stripInlineLineComment(line: string): string {
  let inSingle = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'" && line[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '-' && line[i + 1] === '-') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitCleanStatements(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .map(raw =>
      raw
        .split('\n')
        .map(stripInlineLineComment)
        .filter(line => line.trim().length > 0)
        .join('\n')
        .trim()
    )
    .filter(Boolean);
}

const IDENT = '(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)';
const QUALIFIED_IDENT = `(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})`;
const CREATE_CONCURRENT_RE = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+CONCURRENTLY\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})\\s+ON\\s+${QUALIFIED_IDENT}(?=\\s|\\(|$)`,
  'i'
);
const DROP_CONCURRENT_RE = new RegExp(
  `^DROP\\s+INDEX\\s+CONCURRENTLY\\s+IF\\s+EXISTS\\s+${QUALIFIED_IDENT}\\s*;?$`,
  'i'
);

function normalizeIdent(raw: string): string {
  return raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw.toLowerCase();
}

const COMMIT_STMT_RE = /^(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?\s*;?$/i;
const BEGIN_STMT_RE =
  /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)(?:\s+[^;]+)?\s*;?$/i;

export function findConcurrentMigrationViolations(
  sql: string,
  options: { allowMissingTrailingBegin?: boolean; allowLegacyBlock?: boolean } = {}
): string[] {
  const violations: string[] = [];
  const statements = splitCleanStatements(sql);
  if (statements.length === 0) return ['empty migration'];

  let inTransaction = true;
  let statementTimeoutZero = false;
  let lockTimeoutZero = false;
  const createdTables = new Set<string>();

  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i] ?? '';

    if (COMMIT_STMT_RE.test(stmt)) {
      inTransaction = false;
      continue;
    }
    if (BEGIN_STMT_RE.test(stmt)) {
      inTransaction = true;
      continue;
    }
    for (const tableMatch of stmt.matchAll(
      new RegExp(
        `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_IDENT}(?=\\s|\\(|$)`,
        'gi'
      )
    )) {
      const schemaName = tableMatch[1] ? normalizeIdent(tableMatch[1]) : 'public';
      const tableName = normalizeIdent(tableMatch[2] ?? '');
      createdTables.add(`${schemaName}.${tableName}`);
    }
    if (/^RESET\s+ALL\s*;?$/i.test(stmt)) {
      statementTimeoutZero = false;
      lockTimeoutZero = false;
      continue;
    }
    // PostgreSQL ignores SET LOCAL outside a transaction; only plain or SESSION
    // SET lifts timeouts for subsequent CREATE INDEX CONCURRENTLY statements.
    if (/^SET\s+(?:SESSION\s+)?statement_timeout\s*(?:=|TO)\s*([^;]+?)\s*;?$/i.test(stmt)) {
      statementTimeoutZero = /^SET\s+(?:SESSION\s+)?statement_timeout\s*(?:=|TO)\s*0\s*;?$/i.test(
        stmt
      );
      continue;
    }
    if (/^RESET\s+statement_timeout\s*;?$/i.test(stmt)) {
      statementTimeoutZero = false;
      continue;
    }
    if (/^SET\s+(?:SESSION\s+)?lock_timeout\s*(?:=|TO)\s*([^;]+?)\s*;?$/i.test(stmt)) {
      lockTimeoutZero = /^SET\s+(?:SESSION\s+)?lock_timeout\s*(?:=|TO)\s*0\s*;?$/i.test(stmt);
      continue;
    }
    if (/^RESET\s+lock_timeout\s*;?$/i.test(stmt)) {
      lockTimeoutZero = false;
      continue;
    }

    const stmtNoStrings = stripSqlStringLiterals(stmt);
    // For dynamic SQL (`EXECUTE ...`), scan the raw statement so blocking DDL
    // inside an EXECUTE string literal cannot bypass the guard.
    const ddlScanTarget = /\bEXECUTE\b/i.test(stmtNoStrings) ? stmt : stmtNoStrings;

    if (!options.allowLegacyBlock) {
      const nonConcurrentCreateRe = new RegExp(
        `\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\b(?!\\s+CONCURRENTLY)[^;]*?\\bON\\s+(?:ONLY\\s+)?${QUALIFIED_IDENT}(?=\\s|\\(|$)`,
        'gi'
      );
      let sawNonConcurrentCreate = false;
      for (const match of ddlScanTarget.matchAll(nonConcurrentCreateRe)) {
        sawNonConcurrentCreate = true;
        const targetSchema = match[1] ? normalizeIdent(match[1]) : 'public';
        const targetTable = match[2] ? normalizeIdent(match[2]) : null;
        if (targetTable === null || !createdTables.has(`${targetSchema}.${targetTable}`)) {
          violations.push(`statement ${i}: non-concurrent CREATE INDEX`);
        }
      }
      if (
        !sawNonConcurrentCreate &&
        /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY)/i.test(ddlScanTarget)
      ) {
        violations.push(`statement ${i}: non-concurrent CREATE INDEX`);
      }
      if (/\bDROP\s+INDEX\b(?!\s+CONCURRENTLY)/i.test(ddlScanTarget)) {
        violations.push(`statement ${i}: non-concurrent DROP INDEX`);
      }
    }

    if (options.allowLegacyBlock && /^DO\s+\$\$/i.test(stmt)) continue;

    if (/\bDROP\s+INDEX\s+CONCURRENTLY\b/i.test(stmtNoStrings) && inTransaction) {
      violations.push(`statement ${i}: DROP INDEX CONCURRENTLY runs inside an open transaction`);
    }
    if (!/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(stmtNoStrings)) continue;

    // A single breakpoint chunk with multiple statements (e.g. DROP + CREATE)
    // runs in an implicit transaction in PostgreSQL and fails CONCURRENTLY.
    const semicolons = stmtNoStrings.replace(/;+\s*$/, '').includes(';');
    if (semicolons) {
      violations.push(`statement ${i}: multiple statements share one breakpoint chunk`);
    }

    const createMatch = CREATE_CONCURRENT_RE.exec(stmt);
    if (!createMatch) {
      violations.push(`statement ${i}: unrecognized CREATE INDEX CONCURRENTLY shape`);
      continue;
    }

    const hasIfNotExists = Boolean(createMatch[1]);
    const indexName = normalizeIdent(createMatch[2] ?? '');
    const tableSchema = createMatch[3] ? normalizeIdent(createMatch[3]) : 'public';

    if (hasIfNotExists) {
      violations.push(
        `statement ${i}: CREATE INDEX CONCURRENTLY "${indexName}" must not use IF NOT EXISTS`
      );
    }
    if (inTransaction) {
      violations.push(
        `statement ${i}: CREATE INDEX CONCURRENTLY "${indexName}" runs inside an open transaction`
      );
    }
    if (!statementTimeoutZero || !lockTimeoutZero) {
      violations.push(
        `statement ${i}: CREATE INDEX CONCURRENTLY "${indexName}" requires SET statement_timeout = 0 and SET lock_timeout = 0`
      );
    }

    const prev = statements[i - 1] ?? '';
    const dropMatch = DROP_CONCURRENT_RE.exec(prev);
    const dropSchema = dropMatch?.[1] ? normalizeIdent(dropMatch[1]) : 'public';
    const dropName = dropMatch?.[2] ? normalizeIdent(dropMatch[2]) : null;
    if (dropName !== indexName || dropSchema !== tableSchema) {
      violations.push(
        `statement ${i}: CREATE INDEX CONCURRENTLY "${indexName}" must be immediately preceded by DROP INDEX CONCURRENTLY IF EXISTS for the same index`
      );
    }
  }

  if (!options.allowMissingTrailingBegin && !inTransaction) {
    violations.push('migration must re-open a transaction with BEGIN; before finishing');
  }
  if (statementTimeoutZero || lockTimeoutZero) {
    violations.push('migration must RESET statement_timeout and lock_timeout before finishing');
  }

  return violations;
}

describe('concurrent index migrations', () => {
  it('keeps every concurrent index migration (idx >= 480) zero-downtime and retry-safe', () => {
    const entries = readJournalEntries().filter(entry => entry.idx >= CONCURRENT_GUARD_START_IDX);
    let checked = 0;

    for (const entry of entries) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf-8');
      if (!/\bCONCURRENTLY\b/i.test(sql)) continue;
      checked++;

      const violations = findConcurrentMigrationViolations(sql, {
        allowMissingTrailingBegin: LEGACY_MISSING_TRAILING_BEGIN.has(entry.idx),
        allowLegacyBlock: REVIEWED_PARTITION_PARENT_MIGRATIONS.has(entry.idx),
      });
      expect({ tag: entry.tag, violations }).toEqual({ tag: entry.tag, violations: [] });
    }

    expect(checked).toBeGreaterThanOrEqual(120);
  });

  it('rejects unsafe concurrent index migration shapes', () => {
    const valid = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(valid)).toEqual([]);

    // IF NOT EXISTS skips INVALID indexes left by aborted concurrent builds
    const withIfNotExists = valid.replace(
      'CREATE INDEX CONCURRENTLY "idx_a"',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_a"'
    );
    expect(findConcurrentMigrationViolations(withIfNotExists).length).toBeGreaterThan(0);

    // DROP after CREATE instead of immediately before
    const dropAfterCreate = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(dropAfterCreate).length).toBeGreaterThan(0);

    // Missing timeout SETs
    const missingTimeouts = [
      'COMMIT;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(missingTimeouts).length).toBeGreaterThan(0);

    // DROP + CREATE sharing one breakpoint chunk
    const sharedChunk = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";\nCREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(sharedChunk).length).toBeGreaterThan(0);

    // BEGIN before CREATE
    const insideTx = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'BEGIN;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(insideTx).length).toBeGreaterThan(0);

    // Non-zero timeout override or RESET ALL invalidates zero-timeout state
    const overriddenTimeout = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      "SET statement_timeout = '30s';",
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(overriddenTimeout).length).toBeGreaterThan(0);

    // Missing trailing RESET leaves zero timeouts on the session
    const missingReset = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(missingReset).length).toBeGreaterThan(0);

    // BEGIN TRANSACTION / START TRANSACTION re-open a transaction
    for (const reopen of ['BEGIN TRANSACTION;', 'START TRANSACTION;']) {
      const txReopened = [
        'COMMIT;',
        'SET statement_timeout = 0;',
        'SET lock_timeout = 0;',
        reopen,
        'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
        'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
        'RESET lock_timeout;',
        'RESET statement_timeout;',
        'COMMIT;',
        'BEGIN;',
      ].join('\n--> statement-breakpoint\n');
      expect(findConcurrentMigrationViolations(txReopened).length).toBeGreaterThan(0);
    }

    // Schema-qualified DROP with unqualified table targets the wrong schema
    const wrongSchemaDrop = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "other"."idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(wrongSchemaDrop).length).toBeGreaterThan(0);

    // Schema-qualified DROP matches schema-qualified table
    const schemaQualified = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."idx_b";',
      'CREATE INDEX CONCURRENTLY "idx_b" ON "web_uts_import"."tbl" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(schemaQualified)).toEqual([]);

    // Documented mixed migration with guarded pre-COMMIT DO block for a new table passes
    const mixedMigration = [
      'DO $$ BEGIN CREATE TABLE IF NOT EXISTS "fresh" ("id" text); CREATE INDEX IF NOT EXISTS "idx_fresh" ON "fresh" ("id"); END $$;',
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(mixedMigration)).toEqual([]);

    // Pre-COMMIT DO block targeting an existing table must still fail
    const doExistingTable = [
      'DO $$ BEGIN CREATE INDEX "idx_old" ON "existing_table" ("id"); END $$;',
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(doExistingTable).length).toBeGreaterThan(0);

    // SET LOCAL is ignored outside a transaction and must fail
    const setLocalTimeouts = [
      'COMMIT;',
      'SET LOCAL statement_timeout = 0;',
      'SET LOCAL lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(setLocalTimeouts).length).toBeGreaterThan(0);

    // ON ONLY on an ordinary existing table still takes a blocking SHARE lock and must fail
    const onOnlyOrdinaryTable = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'CREATE INDEX "idx_ordinary" ON ONLY "kilocode_users" ("created_at");',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(onOnlyOrdinaryTable).length).toBeGreaterThan(0);

    // Dynamic blocking DDL inside EXECUTE must still fail
    const executeBlocking = [
      `DO $$ BEGIN EXECUTE 'CREATE INDEX "idx_dyn" ON "existing_table" ("id")'; END $$;`,
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_a";',
      'CREATE INDEX CONCURRENTLY "idx_a" ON "t" ("c");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ].join('\n--> statement-breakpoint\n');
    expect(findConcurrentMigrationViolations(executeBlocking).length).toBeGreaterThan(0);
  });

  it('builds normalizedEmailSql only from immutable built-ins with no bound parameters', () => {
    const dialect = new PgDialect();
    const expression = dialect.sqlToQuery(
      schema.normalizedEmailSql(schema.magic_link_tokens.email)
    );

    expect(expression.params).toEqual([]);
    for (const token of [
      'lower(',
      'btrim(',
      'chr(9)',
      'chr(10)',
      'chr(11)',
      'chr(12)',
      'chr(13)',
      'chr(32)',
      "'googlemail.com'",
      "'gmail.com'",
      'strpos(',
      'split_part(',
      'regexp_replace(',
      "'+'",
    ]) {
      expect(expression.sql).toContain(token);
    }
    expect(expression.sql).not.toMatch(/\$[0-9]+/);
  });

  it('declares the partial briefing-excerpt index with a retry-safe concurrent migration', () => {
    const indexName = 'IDX_cli_sessions_v2_user_org_briefing_excerpt';
    const tableConfig = getTableConfig(schema.cli_sessions_v2);
    const index = tableConfig.indexes.find(candidate => candidate.config.name === indexName);
    expect(index).toBeDefined();
    if (!index) throw new Error(`missing ${indexName}`);
    expect(index.config.unique).toBe(false);
    expect(index.config.concurrently).toBe(true);
    expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual([
      'kilo_user_id',
      'organization_id',
    ]);
    const where = index.config.where;
    expect(where).toBeDefined();
    if (!where) throw new Error(`missing predicate for ${indexName}`);
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(where).sql).toBe('"cli_sessions_v2"."briefing_excerpt" IS NOT NULL');

    const migrationTag = '0642_cli_sessions_v2_user_org_briefing_excerpt_index';
    const statements = fs
      .readFileSync(path.join(MIGRATIONS_DIR, `${migrationTag}.sql`), 'utf-8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${indexName}";`,
      `CREATE INDEX CONCURRENTLY "${indexName}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id") WHERE "cli_sessions_v2"."briefing_excerpt" IS NOT NULL;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const entries = readJournalEntries();
    const latest = entries.at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const latestSnapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
    const currentSnapshot = await generateDrizzleJson(schema);
    const diff = await generateMigration(latestSnapshot, currentSnapshot);
    expect(diff).toEqual([]);
  }, 30_000);
});
