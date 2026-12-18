import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0512_restrict_web_browser_api_roles';
const TABLES = 'public.web_browser_authorities, public.web_browser_continuations';
const REVOKED_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
];

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`), 'utf-8');
}

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

describe('web browser API role revocation migration', () => {
  it('revokes all table and column privileges from PUBLIC and API roles with existence guards', () => {
    const sql = readMigrationSql();
    expect(sql).toContain(`REVOKE ALL ON TABLE ${TABLES} FROM PUBLIC RESTRICT;`);

    const rolesMatch = /FOREACH\s+browser_role\s+IN\s+ARRAY\s+ARRAY\[([^\]]+)\]/i.exec(sql);
    expect(rolesMatch).not.toBeNull();
    const roles = [...(rolesMatch?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(roles).toEqual(REVOKED_ROLES);

    expect(sql).toContain('IF pg_catalog.to_regrole(browser_role) IS NOT NULL THEN');
    expect(sql).toContain(
      `EXECUTE format('REVOKE ALL ON TABLE ${TABLES} FROM %I RESTRICT', browser_role);`
    );
  });

  it('appends a journal entry and snapshot chained to 0511 with no pending schema diff', async () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(512);
    expect(entry.when).toBeGreaterThan(1797600000001);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0511_blocked_openai_identities');

    const metaDir = path.join(__dirname, 'migrations', 'meta');
    const previousSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(
        path.join(metaDir, `${previous.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    );
    const snapshotPath = path.join(
      metaDir,
      `${entry.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const currentSnapshot: Parameters<typeof generateMigration>[0] & {
      id: string;
      prevId: string;
      tables: Record<string, unknown>;
    } = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.id).toBe('1119971a-49c3-43f2-978d-3ca7ef6ef399');
    expect(currentSnapshot.tables['public.web_browser_authorities']).toBeDefined();
    expect(currentSnapshot.tables['public.web_browser_continuations']).toBeDefined();
    expect({
      ...currentSnapshot,
      id: previousSnapshot.id,
      prevId: previousSnapshot.prevId,
    }).toEqual(previousSnapshot);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, currentSnapshot.id);
    const pending = await generateMigration(currentSnapshot, currentSchema);
    expect(pending).toEqual([]);
  });

  it('simulates and then stops Supabase default privileges around the browser tables in the CI ACL script', () => {
    const script = fs.readFileSync(
      path.join(__dirname, '../../../services/sts/sql/browser-acl/check-browser-acl.sh'),
      'utf-8'
    );

    const burlyTag = script.indexOf('if [[ "$tag" == *_burly_texas_twister ]]; then');
    const grantSql = script.indexOf(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
    );
    const revokeBurlyTag = script.indexOf(
      'if [[ "$tag" == *_burly_texas_twister ]]; then',
      burlyTag + 1
    );
    const revokeSql = script.indexOf(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
    );
    const migrationInclude = script.indexOf('printf \'\\\\i /migrations/%s.sql\\n\' "$tag"');

    expect(burlyTag).toBeGreaterThanOrEqual(0);
    expect(grantSql).toBeGreaterThan(burlyTag);
    expect(migrationInclude).toBeGreaterThan(grantSql);
    expect(revokeBurlyTag).toBeGreaterThan(migrationInclude);
    expect(revokeSql).toBeGreaterThan(revokeBurlyTag);
  });
});
