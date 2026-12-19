/**
 * Guards the forward migration that revokes PUBLIC and Supabase API role
 * privileges on the owner-definer organization_local_session_sync_policy view.
 * Reads generated and repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0523_restrict_organization_local_session_sync_policy_roles';
const PREVIOUS_TAG = '0522_credit_transactions_positive_expiry_indexes';
const VIEW_NAME = 'public.organization_local_session_sync_policy';
const ROLES = ['anon', 'authenticated', 'service_role'] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('organization_local_session_sync_policy Supabase roles migration', () => {
  it('appends after 0522 with a linked snapshot', () => {
    const journal = readJournal();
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

  it('revokes PUBLIC and Supabase API role privileges on the view', () => {
    const sql = readMigrationSql();

    const publicRevoke = sql.match(/REVOKE ALL ON TABLE ([^;]+?) FROM PUBLIC RESTRICT;/);
    expect(publicRevoke).not.toBeNull();
    expect(publicRevoke?.[1]).toBe(VIEW_NAME);

    const roleLoop = sql.match(/FOREACH api_role IN ARRAY ARRAY\[([^\]]+)\] LOOP/);
    expect(roleLoop).not.toBeNull();
    const loopRoles = [...(roleLoop?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(loopRoles.sort()).toEqual([...ROLES].sort());

    expect(sql).toContain('IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN');
    const formatRevoke = sql.match(
      /pg_catalog\.format\('REVOKE ALL ON TABLE ([^']+?) FROM %I RESTRICT', api_role\)/
    );
    expect(formatRevoke).not.toBeNull();
    expect(formatRevoke?.[1]).toBe(VIEW_NAME);

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments).not.toMatch(/\b(GRANT|CREATE|DROP|ALTER)\b/i);
  });

  it('leaves the historical 0474 migration untouched', () => {
    const sql = fs.readFileSync(
      path.join(migrationsDir, '0474_organization_local_session_sync_policy.sql'),
      'utf-8'
    );
    expect(sql).toContain('CREATE VIEW "public"."organization_local_session_sync_policy" AS (');
    expect(sql).toContain(
      'GRANT SELECT ON public.organization_local_session_sync_policy TO session_sync_reader;'
    );
    expect(sql).not.toMatch(/REVOKE/);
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
