/**
 * Guards the forward migration that revokes Supabase API role privileges on
 * the non-RLS browser session tables. Reads generated and repository files
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0515_restrict_web_browser_supabase_roles';
const PREVIOUS_TAG = '0392_restrict_web_browser_readers';
const BROWSER_TABLES = [
  'public.web_browser_authorities',
  'public.web_browser_continuations',
] as const;
const ROLES = [
  'kilo_lease_replica_read',
  'uts_reader',
  'anon',
  'authenticated',
  'service_role',
] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('web browser Supabase roles migration', () => {
  it('appends after 0392 with a linked snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousBrowser = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousBrowser) throw new Error('missing 0392 journal entry');
    expect(entry.idx).toBeGreaterThan(previousBrowser.idx);

    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const readSnapshot = (idx: number) =>
      JSON.parse(
        fs.readFileSync(
          path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
          'utf-8'
        )
      ) as { id: string; prevId: string; tables: Record<string, unknown> };
    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(Object.keys(currentSnapshot.tables)).toEqual(Object.keys(previousSnapshot.tables));
  });

  it('revokes PUBLIC and Supabase API role privileges on both browser tables', () => {
    const sql = readMigrationSql();

    const publicRevokes = [...sql.matchAll(/REVOKE ALL ON TABLE ([^;]+?) FROM PUBLIC RESTRICT;/g)];
    expect(publicRevokes).toHaveLength(1);
    const publicTables = publicRevokes[0]?.[1] ?? '';
    for (const table of BROWSER_TABLES) {
      expect(publicTables).toContain(table);
    }

    const roleLoop = sql.match(/FOREACH browser_role IN ARRAY ARRAY\[([^\]]+)\] LOOP/);
    expect(roleLoop).not.toBeNull();
    const loopRoles = [...(roleLoop?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(loopRoles.sort()).toEqual([...ROLES].sort());

    expect(sql).toContain('IF pg_catalog.to_regrole(browser_role) IS NOT NULL THEN');
    const formatRevoke = sql.match(
      /pg_catalog\.format\('REVOKE ALL ON TABLE ([^']+?) FROM %I RESTRICT', browser_role\)/
    );
    expect(formatRevoke).not.toBeNull();
    const formatTables = formatRevoke?.[1] ?? '';
    for (const table of BROWSER_TABLES) {
      expect(formatTables).toContain(table);
    }

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments).not.toMatch(/\b(GRANT|CREATE|DROP|ALTER)\b/i);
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

  it('simulates Supabase default privileges around 0391 in the browser ACL check', () => {
    const script = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'services',
        'sts',
        'sql',
        'browser-acl',
        'check-browser-acl.sh'
      ),
      'utf-8'
    );

    const blocks = [
      ...script.matchAll(
        /if \[\[ "\$tag" == 0391_burly_texas_twister \]\]; then\n([\s\S]*?)\n\s*fi/g
      ),
    ].map(match => match[1] ?? '');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
    );
    expect(blocks[1]).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
    );

    const grantIndex = script.indexOf(blocks[0] ?? '');
    const includeIndex = script.indexOf('printf \'\\\\i /migrations/%s.sql\\n\' "$tag"');
    const revokeIndex = script.indexOf(blocks[1] ?? '');
    expect(grantIndex).toBeGreaterThanOrEqual(0);
    expect(includeIndex).toBeGreaterThan(grantIndex);
    expect(revokeIndex).toBeGreaterThan(includeIndex);
  });
});
