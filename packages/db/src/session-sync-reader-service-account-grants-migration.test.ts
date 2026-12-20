/**
 * Guards the forward migration that grants session_sync_reader the
 * organization_service_accounts columns the shared membership predicate reads.
 * Reads generated and repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const MIGRATION_TAG = '0545_grant_session_sync_reader_organization_service_accounts';
const PREVIOUS_TAG = '0544_operation_ledgers_hosted_delete_due_index';
const TABLE_NAME = 'public.organization_service_accounts';
const GRANTED_COLUMNS = ['kilo_user_id', 'status', 'deleted_at'];

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('session_sync_reader organization service account grants migration', () => {
  it('appends after 0544 with a linked snapshot', () => {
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
      ) as { id: string; prevId: string };
    expect(readSnapshot(entry.idx).prevId).toBe(readSnapshot(previousEntry.idx).id);
  });

  it('grants only the service-account columns when session_sync_reader exists', () => {
    const sql = readMigrationSql();

    expect(sql).toContain("rolname = 'session_sync_reader'");
    const grant = sql.match(
      /GRANT SELECT \(([^)]+)\)\s+ON public\.organization_service_accounts TO session_sync_reader;/
    );
    expect(grant).not.toBeNull();
    const columns = (grant?.[1] ?? '')
      .split(',')
      .map(column => column.trim())
      .sort();
    expect(columns).toEqual([...GRANTED_COLUMNS].sort());
    expect(sql).toContain(`ON ${TABLE_NAME}`);
    expect(sql).not.toMatch(/\bGRANT\s+SELECT\s+ON\b/i);
  });
});
