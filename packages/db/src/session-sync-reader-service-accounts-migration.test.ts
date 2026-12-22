/**
 * Guards the forward migration that grants session_sync_reader column-level
 * SELECT on the organization_service_accounts status columns read by
 * organization membership helpers. Reads generated and repository files only,
 * so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0551_grant_session_sync_reader_service_accounts';
const PREVIOUS_TAG = '0550_device_session_realtime_closes_pending_unique_index';
const EXPECTED_COLUMNS = ['deleted_at', 'kilo_user_id', 'organization_id', 'status'] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, unknown>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
      'utf-8'
    )
  ) as { id: string; prevId: string; tables: Record<string, unknown> };
}

describe('session_sync_reader organization_service_accounts migration', () => {
  it('appends after 0550 with a linked snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousEntry = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousEntry) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(551);
    expect(entry.idx).toBeGreaterThan(previousEntry.idx);
    expect(entry.when).toBeGreaterThan(previousEntry.when);

    const previousSnapshot = readSnapshot(previousEntry.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(Object.keys(currentSnapshot.tables)).toEqual(Object.keys(previousSnapshot.tables));
  });

  it('grants column-level SELECT only on the membership status columns to session_sync_reader', () => {
    const sql = readMigrationSql();
    expect(sql).toContain(
      "IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader') THEN"
    );

    const grantMatch = sql.match(
      /GRANT SELECT \(([^)]+)\)\s+ON public\.organization_service_accounts TO session_sync_reader;/
    );
    expect(grantMatch).not.toBeNull();
    const grantedColumns = (grantMatch?.[1] ?? '')
      .split(',')
      .map(col => col.trim())
      .sort();
    expect(grantedColumns).toEqual([...EXPECTED_COLUMNS]);

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments.match(/\bGRANT\b/gi)).toHaveLength(1);
    expect(withoutComments).not.toMatch(/\bTO\s+(PUBLIC|anon|authenticated|service_role)\b/i);
    expect(withoutComments).not.toMatch(/\b(CREATE|DROP|ALTER|INSERT|UPDATE|DELETE)\b/i);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });
});
