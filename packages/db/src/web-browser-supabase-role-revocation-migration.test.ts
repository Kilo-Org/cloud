/**
 * Guards the forward migration that revokes Supabase API role privileges on
 * the non-RLS browser session tables. Like `migration-journal.test.ts` this
 * reads generated files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0509_restrict_web_browser_supabase_roles';
const RESTRICTED_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
];

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('web browser Supabase role revocation migration', () => {
  it('revokes all privileges from PUBLIC and every Supabase and reader role', () => {
    const sql = readMigrationSql();

    expect(sql).toMatch(
      /REVOKE ALL ON TABLE public\.web_browser_authorities, public\.web_browser_continuations FROM PUBLIC RESTRICT;/
    );

    const arrayMatch = /ARRAY\s*\[([^\]]*)\]/i.exec(sql);
    const roleList = arrayMatch?.[1];
    if (!roleList) throw new Error('missing restricted role list');
    const roles = [...roleList.matchAll(/'([^']+)'/g)].map(match => match[1] ?? '');
    expect(new Set(roles)).toEqual(new Set(RESTRICTED_ROLES));

    expect(sql).toMatch(/pg_catalog\.to_regrole\(browser_role\) IS NOT NULL/);
    expect(sql).toMatch(/pg_catalog\.format\(/);
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE public\.web_browser_authorities, public\.web_browser_continuations FROM %I RESTRICT/
    );
  });

  it('is appended after the latest migration with a chained snapshot', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(509);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0508_usage_hourly_repairs');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as { id: string; prevId: string };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.id).not.toBe(previousSnapshot.id);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);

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

  it('simulates Supabase default table privileges around the browser table creation', () => {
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
    const grantAt = script.indexOf(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
    );
    const createAt = script.indexOf('0391_burly_texas_twister');
    expect(grantAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(-1);
    expect(script).toMatch(
      /if \[\[ "\$tag" == 0391_burly_texas_twister \]\]; then\s+echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'/
    );
    expect(script).toMatch(
      /if \[\[ "\$tag" == "\$upgrade_tag" \]\]; then\s+echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'/
    );
    // The simulated default grants must still be read by the ACL matrix.
    expect(script).toMatch(/sql -f "\$acl_dir\/browser-acl-matrix\.sql"/);
  });
});
