/**
 * Universal zero-downtime concurrent-index migration guard for `@kilocode/db`.
 *
 * Replaces per-migration copy-pasted index-migration suites with two repo-wide
 * invariants that cover every existing and future concurrent index migration:
 *   1. Every migration at idx >= 480 that uses `CONCURRENTLY` exits Drizzle's
 *      implicit transaction (`COMMIT;`), re-opens it (`BEGIN;`), avoids
 *      write-blocking `CREATE/DROP INDEX` statements, and makes every
 *      concurrent index build retry-safe (`IF NOT EXISTS` or a matching
 *      `DROP INDEX CONCURRENTLY IF EXISTS`).
 *   2. `schema.ts` has zero pending diff against the latest generated snapshot
 *      (run once for the entire schema instead of repeating per migration).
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
const LEGACY_NON_RETRY_SAFE = new Set([521, 595, 601]);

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

describe('concurrent index migrations', () => {
  it('keeps every concurrent index migration (idx >= 480) zero-downtime and retry-safe', () => {
    const entries = readJournalEntries().filter(entry => entry.idx >= CONCURRENT_GUARD_START_IDX);
    let checked = 0;

    for (const entry of entries) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf-8');
      if (!/\bCONCURRENTLY\b/i.test(sql)) continue;
      checked++;

      const statements = splitCleanStatements(sql);
      expect({ tag: entry.tag, first: statements[0] }).toEqual({
        tag: entry.tag,
        first: expect.stringMatching(/^COMMIT\s*;?$/i),
      });

      if (!LEGACY_MISSING_TRAILING_BEGIN.has(entry.idx)) {
        expect({ tag: entry.tag, last: statements.at(-1) }).toEqual({
          tag: entry.tag,
          last: expect.stringMatching(/^BEGIN\s*;?$/i),
        });
      }

      if (!LEGACY_NON_CONCURRENT_BLOCK.has(entry.idx)) {
        for (const statement of statements) {
          expect({
            tag: entry.tag,
            blockingCreate: /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY)/i.test(statement),
            blockingDrop: /\bDROP\s+INDEX\b(?!\s+CONCURRENTLY)/i.test(statement),
          }).toEqual({
            tag: entry.tag,
            blockingCreate: false,
            blockingDrop: false,
          });
        }
      }

      if (!LEGACY_NON_RETRY_SAFE.has(entry.idx)) {
        const createRe =
          /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(IF\s+NOT\s+EXISTS\s+)?"([^"]+)"/gi;
        for (const match of sql.matchAll(createRe)) {
          const hasIfNotExists = Boolean(match[1]);
          const indexName = match[2];
          const escaped = indexName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const hasDropIfExists = new RegExp(
            `DROP\\s+INDEX\\s+CONCURRENTLY\\s+IF\\s+EXISTS\\s+"${escaped}"`,
            'i'
          ).test(sql);
          expect({
            tag: entry.tag,
            indexName,
            retrySafe: hasIfNotExists || hasDropIfExists,
          }).toEqual({
            tag: entry.tag,
            indexName,
            retrySafe: true,
          });
        }
      }
    }

    expect(checked).toBeGreaterThanOrEqual(120);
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
