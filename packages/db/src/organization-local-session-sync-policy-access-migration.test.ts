/**
 * Guards the privilege lockdown on the definer-privilege view
 * `public.organization_local_session_sync_policy`. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0498_restrict_organization_local_session_sync_policy_access';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const SUPABASE_API_ROLES = ['anon', 'authenticated', 'service_role'] as const;

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('organization local session sync policy view access', () => {
  it('revokes PUBLIC and Supabase API role privileges on the view', () => {
    const sql = readMigrationSql();

    expect(sql).toMatch(
      /\bREVOKE\s+ALL\s+ON\s+TABLE\s+public\.organization_local_session_sync_policy\s+FROM\s+PUBLIC\s+RESTRICT\b/i
    );

    for (const role of SUPABASE_API_ROLES) {
      expect(sql).toContain(`'${role}'`);
      expect(sql).toMatch(
        new RegExp(
          String.raw`REVOKE\s+ALL\s+ON\s+TABLE\s+public\.organization_local_session_sync_policy\s+FROM\s+%I\s+RESTRICT`
        )
      );
      expect(sql).toMatch(
        new RegExp(
          String.raw`IF\s+EXISTS\s*\(\s*SELECT\s+FROM\s+pg_catalog\.pg_roles\s+WHERE\s+rolname\s*=\s*role_name\s*\)`
        )
      );
    }
  });

  it('keeps the view owner-definer and does not touch the session_sync_reader grant', () => {
    const sql = readMigrationSql();
    expect(sql).not.toMatch(/security_invoker\s*=\s*true/i);
    expect(sql).not.toMatch(/\bGRANT\b/i);
    expect(sql).not.toMatch(/\bREVOKE\b[^;]*session_sync_reader/i);
  });

  it('links the generated snapshot to the previous migration and preserves the view shape', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as {
      entries: {
        idx: number;
        when: number;
        tag: string;
        version: string;
        breakpoints: boolean;
      }[];
    };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(498);
    expect(entry.version).toBe('7');
    expect(entry.breakpoints).toBe(true);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(previous.when).toBe(1797500002000);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string; [key: string]: unknown };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as { id: string; prevId: string; [key: string]: unknown };

    expect(currentSnapshot.id).not.toBe(previousSnapshot.id);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const { id: _currentId, prevId: _currentPrevId, ...currentContents } = currentSnapshot;
    const { id: _previousId, prevId: _previousPrevId, ...previousContents } = previousSnapshot;
    expect(currentContents).toEqual(previousContents);
    expect(Object.keys((currentSnapshot.views as Record<string, unknown>) ?? {})).toContain(
      'public.organization_local_session_sync_policy'
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.at(-1)?.tag).toBe(MIGRATION_TAG);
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
