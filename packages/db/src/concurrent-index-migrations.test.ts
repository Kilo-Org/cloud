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
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const META_DIR = path.join(MIGRATIONS_DIR, 'meta');
const CONCURRENT_GUARD_START_IDX = 480;

// Legacy migrations predating this universal guard (allowed, never required).
const LEGACY_MISSING_TRAILING_BEGIN = new Set([591]);
const LEGACY_NON_CONCURRENT_BLOCK = new Set([562]);

type JournalEntry = { idx: number; when: number; tag: string };

function readJournalEntries(): JournalEntry[] {
  const journal = JSON.parse(fs.readFileSync(path.join(META_DIR, '_journal.json'), 'utf-8')) as {
    entries: JournalEntry[];
  };
  return journal.entries;
}

function splitCleanStatements(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .map(raw =>
      raw
        .split('\n')
        .filter(line => !line.trim().startsWith('--'))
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

export function findConcurrentMigrationViolations(
  sql: string,
  options: { allowMissingTrailingBegin?: boolean; allowLegacyBlock?: boolean } = {}
): string[] {
  const violations: string[] = [];
  const statements = splitCleanStatements(sql);
  if (statements.length === 0) return ['empty migration'];

  if (!/^COMMIT\s*;?$/i.test(statements[0] ?? '')) {
    violations.push(`first statement must be COMMIT; (got ${statements[0]?.slice(0, 40)})`);
  }
  if (!options.allowMissingTrailingBegin && !/^BEGIN\s*;?$/i.test(statements.at(-1) ?? '')) {
    violations.push(`last statement must be BEGIN; (got ${statements.at(-1)?.slice(0, 40)})`);
  }

  let inTransaction = true;
  let statementTimeoutZero = false;
  let lockTimeoutZero = false;

  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i] ?? '';

    if (/^COMMIT\s*;?$/i.test(stmt)) {
      inTransaction = false;
      continue;
    }
    if (/^BEGIN\s*;?$/i.test(stmt)) {
      inTransaction = true;
      continue;
    }
    if (/^SET\s+statement_timeout\s*=\s*0\s*;?$/i.test(stmt)) {
      statementTimeoutZero = true;
      continue;
    }
    if (/^RESET\s+statement_timeout\s*;?$/i.test(stmt)) {
      statementTimeoutZero = false;
      continue;
    }
    if (/^SET\s+lock_timeout\s*=\s*0\s*;?$/i.test(stmt)) {
      lockTimeoutZero = true;
      continue;
    }
    if (/^RESET\s+lock_timeout\s*;?$/i.test(stmt)) {
      lockTimeoutZero = false;
      continue;
    }

    if (!options.allowLegacyBlock) {
      if (/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY)/i.test(stmt)) {
        violations.push(`statement ${i}: non-concurrent CREATE INDEX`);
      }
      if (/\bDROP\s+INDEX\b(?!\s+CONCURRENTLY)/i.test(stmt)) {
        violations.push(`statement ${i}: non-concurrent DROP INDEX`);
      }
    }

    if (options.allowLegacyBlock && /^DO\s+\$\$/i.test(stmt)) continue;
    if (!/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(stmt)) continue;

    // A single breakpoint chunk with multiple statements (e.g. DROP + CREATE)
    // runs in an implicit transaction in PostgreSQL and fails CONCURRENTLY.
    const semicolons = stmt.replace(/;+\s*$/, '').includes(';');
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
    const tableSchema = createMatch[3] ? normalizeIdent(createMatch[3]) : null;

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
    const dropSchema = dropMatch?.[1] ? normalizeIdent(dropMatch[1]) : null;
    const dropName = dropMatch?.[2] ? normalizeIdent(dropMatch[2]) : null;
    if (dropName !== indexName || (tableSchema !== null && dropSchema !== tableSchema)) {
      violations.push(
        `statement ${i}: CREATE INDEX CONCURRENTLY "${indexName}" must be immediately preceded by DROP INDEX CONCURRENTLY IF EXISTS for the same index`
      );
    }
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
        allowLegacyBlock: LEGACY_NON_CONCURRENT_BLOCK.has(entry.idx),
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
