/**
 * Guards the forward migration that grants the session sync reader SELECT on
 * the service-account columns its organization policy reads. Reads generated
 * and repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0549_grant_session_sync_reader_service_account_columns';
const PREVIOUS_TAG = '0548_organizations_live_enterprise_id';
const TABLE_NAME = 'public.organization_service_accounts';
const READER_ROLE = 'session_sync_reader';
const COLUMNS = ['deleted_at', 'kilo_user_id', 'status'] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('session sync reader service-account columns migration', () => {
  it('appends after 0548 with a linked snapshot', () => {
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

  it('grants the reader role SELECT on only the service-account columns it reads', () => {
    const sql = readMigrationSql();

    expect(sql).toContain(
      `IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${READER_ROLE}') THEN`
    );

    const grant = sql.match(
      new RegExp(`GRANT SELECT \\(([^)]+)\\)\\s+ON\\s+(\\S+)\\s+TO\\s+${READER_ROLE};`)
    );
    expect(grant).not.toBeNull();
    const columns = (grant?.[1] ?? '')
      .split(',')
      .map(column => column.trim())
      .filter(Boolean)
      .sort();
    expect(columns).toEqual([...COLUMNS].sort());
    expect(grant?.[2]).toBe(TABLE_NAME);

    expect(sql).not.toMatch(/\bGRANT\s+SELECT\s+ON\b/i);
    expect(sql).not.toMatch(/\bGRANT\s+ALL\b/i);
    expect(sql).not.toMatch(/\b(REVOKE|CREATE|DROP|ALTER)\b/i);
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
