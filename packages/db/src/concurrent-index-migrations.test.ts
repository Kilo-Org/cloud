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
import type { SQL } from 'drizzle-orm';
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

type SnapshotIndex = {
  name: string;
  columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
  where?: string;
  concurrently?: boolean;
};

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

  it('keeps the organization cli_sessions_v2 updated_at index partial and concurrent', () => {
    const latest = readJournalEntries().at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: { expression: string; asc: boolean; nulls: string }[];
              where?: string;
              concurrently?: boolean;
            }
          >;
        }
      >;
    };

    expect(
      snapshot.tables['public.cli_sessions_v2']?.indexes[
        'IDX_cli_sessions_v2_user_org_top_level_updated'
      ]
    ).toEqual({
      name: 'IDX_cli_sessions_v2_user_org_top_level_updated',
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'updated_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where:
        '"cli_sessions_v2"."organization_id" IS NOT NULL AND "cli_sessions_v2"."parent_session_id" IS NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('keeps the briefing excerpt clearing index partial and concurrent', () => {
    const latest = readJournalEntries().at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
              isUnique: boolean;
              where?: string;
              concurrently?: boolean;
              method?: string;
              with?: Record<string, unknown>;
            }
          >;
        }
      >;
    };

    expect(
      snapshot.tables['public.cli_sessions_v2']?.indexes[
        'IDX_cli_sessions_v2_user_org_briefing_excerpt'
      ]
    ).toEqual({
      name: 'IDX_cli_sessions_v2_user_org_briefing_excerpt',
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
      where: '"cli_sessions_v2"."briefing_excerpt" IS NOT NULL',
    });
  });

  it('keeps the workspace PR refresh candidate index covering, ordered, partial, and concurrent', () => {
    const latest = readJournalEntries().at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
              isUnique: boolean;
              where?: string;
              concurrently?: boolean;
              method?: string;
              with?: Record<string, unknown>;
            }
          >;
        }
      >;
    };

    expect(
      snapshot.tables['public.cli_sessions_v2']?.indexes[
        'IDX_cli_sessions_v2_worktree_owner_org_pr_refresh'
      ]
    ).toEqual({
      name: 'IDX_cli_sessions_v2_worktree_owner_org_pr_refresh',
      columns: [
        {
          expression: 'cloud_agent_worktree_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: '("pr_link_verified_at" IS NOT NULL) DESC',
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
        { expression: 'updated_at', asc: false, isExpression: false, nulls: 'first' },
        { expression: 'session_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where:
        '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('serves unified session list scopes and timestamp order with non-partial concurrent indexes', () => {
    const latest = readJournalEntries().at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<string, { indexes: Record<string, SnapshotIndex> }>;
    };

    const expected: [string, string, string][] = [
      ['cli_sessions', 'updated_at', 'IDX_cli_sessions_user_org_updated'],
      ['cli_sessions', 'created_at', 'IDX_cli_sessions_user_org_created'],
      ['cli_sessions_v2', 'updated_at', 'IDX_cli_sessions_v2_user_org_updated'],
      ['cli_sessions_v2', 'created_at', 'IDX_cli_sessions_v2_user_org_created'],
    ];

    for (const [table, timestampColumn, name] of expected) {
      const index = snapshot.tables[`public.${table}`]?.indexes[name];
      expect(index).toEqual({
        name,
        columns: [
          { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
          { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
          { expression: timestampColumn, isExpression: false, asc: false, nulls: 'first' },
        ],
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }

    // The partial top-level organization index must remain intact alongside the
    // broader non-partial indexes.
    expect(
      snapshot.tables['public.cli_sessions_v2']?.indexes[
        'IDX_cli_sessions_v2_user_org_top_level_updated'
      ]?.where
    ).toBe(
      '"cli_sessions_v2"."organization_id" IS NOT NULL AND "cli_sessions_v2"."parent_session_id" IS NULL'
    );

    const tenants: (string | null)[] = [null, 'org-1'];
    const orderColumns = ['updated_at', 'created_at'] as const;
    const tables = ['cli_sessions', 'cli_sessions_v2'];
    const rowsPerTenant = 40;
    const tenantsPerUser = 17;
    const limit = 25;
    const unindexedWork =
      tables.length * tenants.length * orderColumns.length * 2 * rowsPerTenant * tenantsPerUser;
    let indexedWork = 0;

    for (const table of tables) {
      const indexes = Object.values(snapshot.tables[`public.${table}`]?.indexes ?? {});
      for (const tenant of tenants) {
        for (const orderColumn of orderColumns) {
          for (const includeSubSessions of [false, true]) {
            const serving = indexes.find(index => {
              const where = index.where ?? '';
              if (tenant === null && where.includes('"organization_id" IS NOT NULL')) return false;
              if (includeSubSessions && where.includes('"parent_session_id" IS NULL')) return false;
              const [owner, org, timestamp] = index.columns;
              return (
                owner?.expression === 'kilo_user_id' &&
                org?.expression === 'organization_id' &&
                timestamp?.expression === orderColumn &&
                timestamp.asc === false
              );
            });
            expect(serving?.name).toBeDefined();
            indexedWork += serving
              ? Math.min(rowsPerTenant, limit)
              : rowsPerTenant * tenantsPerUser;
          }
        }
      }
    }

    expect(indexedWork * 2).toBeLessThan(unindexedWork);
  });

  it('indexes the failure-history retention expression concurrently', () => {
    const latest = readJournalEntries().at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<string, { indexes: Record<string, SnapshotIndex> }>;
    };

    expect(
      snapshot.tables['public.cloud_agent_session_runs']?.indexes[
        'IDX_cloud_agent_session_runs_session_retention_at'
      ]
    ).toEqual({
      name: 'IDX_cloud_agent_session_runs_session_retention_at',
      columns: [
        { expression: 'cloud_agent_session_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'coalesce("queued_at", "terminal_at") DESC',
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('keeps the api_request_log_2 created_at id keyset index concurrent and non-partial', () => {
    const latest = readJournalEntries().at(-1);
    if (!latest) throw new Error('migration journal is empty');
    const snapshotPath = path.join(
      META_DIR,
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<string, { indexes: Record<string, SnapshotIndex> }>;
    };

    const indexes = snapshot.tables['public.api_request_log_2']?.indexes ?? {};
    expect(indexes['idx_api_request_log_2_created_at_id']).toEqual({
      name: 'idx_api_request_log_2_created_at_id',
      columns: [
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes['idx_api_request_log_2_created_at']?.name).toBe(
      'idx_api_request_log_2_created_at'
    );
  });

  it('keeps the shared CLI session user/created composite index concurrent and additive', () => {
    const migrationTag = '0659_shared_cli_sessions_user_created_index';
    const migration = readJournalEntries().find(entry => entry.tag === migrationTag);
    if (!migration) throw new Error(`migration journal entry not found: ${migrationTag}`);
    const snapshotPath = path.join(
      META_DIR,
      `${migration.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            SnapshotIndex & { isUnique?: boolean; method?: string; with?: Record<string, unknown> }
          >;
        }
      >;
    };

    const indexes = snapshot.tables['public.shared_cli_sessions']?.indexes;
    expect(indexes?.['IDX_shared_cli_sessions_user_created']).toEqual({
      name: 'IDX_shared_cli_sessions_user_created',
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });

    // Existing single-column indexes must remain in place alongside the composite.
    for (const retained of [
      'IDX_shared_cli_sessions_session_id',
      'IDX_shared_cli_sessions_kilo_user_id',
      'IDX_shared_cli_sessions_created_at',
    ]) {
      expect(indexes?.[retained]).toBeDefined();
    }

    const statements = fs
      .readFileSync(path.join(MIGRATIONS_DIR, `${migrationTag}.sql`), 'utf-8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_shared_cli_sessions_user_created";',
      'CREATE INDEX CONCURRENTLY "IDX_shared_cli_sessions_user_created" ON "shared_cli_sessions" USING btree ("kilo_user_id","created_at");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  it('keeps the organization audit log org/created composite index concurrent and additive', () => {
    const migrationTag = '0662_organization_audit_logs_org_created_index';
    const migration = readJournalEntries().find(entry => entry.tag === migrationTag);
    if (!migration) throw new Error(`migration journal entry not found: ${migrationTag}`);
    const snapshotPath = path.join(
      META_DIR,
      `${migration.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            SnapshotIndex & { isUnique?: boolean; method?: string; with?: Record<string, unknown> }
          >;
        }
      >;
    };

    const indexes = snapshot.tables['public.organization_audit_logs']?.indexes;
    expect(indexes?.['IDX_organization_audit_logs_organization_id_created_at']).toEqual({
      name: 'IDX_organization_audit_logs_organization_id_created_at',
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });

    // Existing indexes must remain in place alongside the composite.
    for (const retained of [
      'IDX_organization_audit_logs_organization_id',
      'IDX_organization_audit_logs_action',
      'IDX_organization_audit_logs_actor_id',
      'IDX_organization_audit_logs_created_at',
      'IDX_organization_audit_logs_details_email',
      'IDX_organization_audit_logs_details_emails',
    ]) {
      expect(indexes?.[retained]).toBeDefined();
    }

    const statements = fs
      .readFileSync(path.join(MIGRATIONS_DIR, `${migrationTag}.sql`), 'utf-8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_audit_logs_organization_id_created_at";',
      'CREATE INDEX CONCURRENTLY "IDX_organization_audit_logs_organization_id_created_at" ON "organization_audit_logs" USING btree ("organization_id","created_at");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  it('keeps the pending notification created_at partial index concurrent and additive', () => {
    const dialect = new PgDialect();
    const schemaIndexes = getTableConfig(schema.security_finding_notifications).indexes;
    const schemaIndex = schemaIndexes.find(
      index => index.config.name === 'idx_security_finding_notifications_pending_created_at'
    );
    if (!schemaIndex) throw new Error('schema index not found');
    expect(
      schemaIndex.config.columns.map(column => {
        const name = (column as { name?: unknown }).name;
        return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
      })
    ).toEqual(['created_at', 'id']);
    expect(schemaIndex.config.unique).toBe(false);
    expect(schemaIndex.config.concurrently).toBe(true);
    expect(
      schemaIndex.config.where ? dialect.sqlToQuery(schemaIndex.config.where).sql : undefined
    ).toBe(`"security_finding_notifications"."status" = 'pending'`);
    expect(
      schemaIndexes.some(
        index => index.config.name === 'idx_security_finding_notifications_pending'
      )
    ).toBe(true);

    const migrationTag = '0669_security_finding_notifications_pending_created_at_index';
    const migration = readJournalEntries().find(entry => entry.tag === migrationTag);
    if (!migration) throw new Error(`migration journal entry not found: ${migrationTag}`);
    const snapshotPath = path.join(
      META_DIR,
      `${migration.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            SnapshotIndex & { isUnique?: boolean; method?: string; with?: Record<string, unknown> }
          >;
        }
      >;
    };

    const indexes = snapshot.tables['public.security_finding_notifications']?.indexes;
    expect(indexes?.['idx_security_finding_notifications_pending_created_at']).toEqual({
      name: 'idx_security_finding_notifications_pending_created_at',
      columns: [
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"security_finding_notifications"."status" = 'pending'`,
      concurrently: true,
      method: 'btree',
      with: {},
    });

    // selectPendingDue filters on next_attempt_at and orders by next_attempt_at, created_at, id.
    expect(indexes?.['idx_security_finding_notifications_pending']).toBeDefined();

    const statements = fs
      .readFileSync(path.join(MIGRATIONS_DIR, `${migrationTag}.sql`), 'utf-8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_finding_notifications_pending_created_at";',
      `CREATE INDEX CONCURRENTLY "idx_security_finding_notifications_pending_created_at" ON "security_finding_notifications" USING btree ("created_at","id") WHERE "security_finding_notifications"."status" = 'pending';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  // Canonical pure-suite global schema-diff guard: do not duplicate this check in per-migration tests.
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
