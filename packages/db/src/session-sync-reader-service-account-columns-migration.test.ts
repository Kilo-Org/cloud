/**
 * Guards the forward migration that grants the session-sync restricted reader
 * SELECT on the service-account status columns used by organization membership
 * checks. Reads generated and repository files only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0565_session_sync_reader_service_account_columns';
const PREVIOUS_TAG = '0564_bot_requests_created_by_created_at_index';
const READER = 'session_sync_reader';
const SERVICE_ACCOUNTS_TABLE = 'public.organization_service_accounts';
const GRANTED_COLUMNS = ['deleted_at', 'kilo_user_id', 'status'] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

function parseColumnList(fragment: string): string[] {
  return fragment
    .split(',')
    .map(column => column.trim())
    .filter(column => column.length > 0)
    .sort();
}

describe('session_sync_reader service-account columns migration', () => {
  it('appends after 0564 with a linked snapshot', () => {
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

  it('grants SELECT on only the service-account status columns when the reader role exists', () => {
    const sql = readMigrationSql();

    expect(sql).toContain(
      `IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${READER}') THEN`
    );
    const grants = [
      ...sql.matchAll(
        new RegExp(
          `GRANT\\s+SELECT\\s*\\(([^)]+)\\)\\s+ON\\s+([^\\s]+)\\s+TO\\s+${READER}\\s*;`,
          'gi'
        )
      ),
    ];
    expect(grants).toHaveLength(1);
    expect(grants[0]?.[2]).toBe(SERVICE_ACCOUNTS_TABLE);
    expect(parseColumnList(grants[0]?.[1] ?? '')).toEqual([...GRANTED_COLUMNS]);

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments).not.toMatch(/\b(UPDATE|INSERT|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b/i);
    expect(withoutComments).not.toMatch(
      new RegExp(`GRANT\\s+SELECT\\s+ON\\s+${SERVICE_ACCOUNTS_TABLE}`, 'i')
    );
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
