/**
 * Guards the migration that grants the Session Sync reader the service-account
 * columns its organization membership lookup reads. Reads generated files only,
 * so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const MIGRATION_TAG = '0566_grant_session_sync_reader_service_accounts';
const PREVIOUS_TAG = '0565_org_mcp_connect_events_connection_list_indexes';
const migrationsDir = path.join(__dirname, 'migrations');

describe('session_sync_reader service-account grant migration', () => {
  it('appends after 0565 with a linked snapshot', () => {
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousEntry = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousEntry) throw new Error('missing previous journal entry');
    expect(entry.idx).toBeGreaterThan(previousEntry.idx);
    expect(entry.when).toBeGreaterThan(previousEntry.when);

    const readSnapshot = (idx: number) =>
      JSON.parse(
        fs.readFileSync(
          path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
          'utf-8'
        )
      ) as { id: string; prevId: string; tables: Record<string, unknown> };
    const previousSnapshot = readSnapshot(previousEntry.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(Object.keys(currentSnapshot.tables)).toEqual(Object.keys(previousSnapshot.tables));
  });

  it('grants the service-account columns to the reader role when the role exists', () => {
    const sql = fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');

    expect(sql).toContain(
      "IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader') THEN"
    );
    expect(sql).toContain('GRANT SELECT (kilo_user_id, status, deleted_at)');
    expect(sql).toContain('ON public.organization_service_accounts TO session_sync_reader');
  });
});
