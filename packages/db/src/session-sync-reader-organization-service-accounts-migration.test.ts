/**
 * Tests the forward migration that lets the restricted session-sync reader
 * evaluate organization membership for service accounts. Reads generated and
 * repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const MIGRATION_TAG = '0556_session_sync_reader_organization_service_accounts';
const PREVIOUS_TAG = '0555_usage_v2_numeric_organization';
const TABLE_NAME = 'public.organization_service_accounts';
const READER = 'session_sync_reader';
const COLUMNS = ['organization_id', 'kilo_user_id', 'status', 'deleted_at'] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('session-sync reader organization service accounts migration', () => {
  it('appends after 0555 with a linked snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousEntry = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousEntry) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(previousEntry.idx + 1);
    expect(entry.when).toBeGreaterThan(previousEntry.when);

    const readSnapshot = (idx: number) =>
      JSON.parse(
        fs.readFileSync(
          path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
          'utf-8'
        )
      ) as {
        id: string;
        prevId: string;
        tables: Record<string, unknown>;
      };
    const previousSnapshot = readSnapshot(previousEntry.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(Object.keys(currentSnapshot.tables)).toEqual(Object.keys(previousSnapshot.tables));
  });

  it('grants the membership columns to the reader when the role exists', () => {
    const sql = readMigrationSql();

    expect(sql).toContain(
      `IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${READER}') THEN`
    );
    const grant = sql.match(
      new RegExp(
        `GRANT SELECT \\(([^)]+)\\)\\s+ON ${TABLE_NAME.replace(/\./g, '\\.')} TO ${READER};`
      )
    );
    expect(grant).not.toBeNull();
    const grantedColumns = [...(grant?.[1] ?? '').matchAll(/([a-z_]+)/g)]
      .map(match => match[1])
      .sort();
    expect(grantedColumns).toEqual([...COLUMNS].sort());
    expect(sql.replace(/--.*$/gm, '')).not.toMatch(/\bGRANT ALL\b|\bTO PUBLIC\b|\bTO anon\b/i);
  });
});
