/**
 * Guards the forward migration that strips Supabase API role privileges from
 * the non-RLS web browser session tables. Like `migration-journal.test.ts` this
 * reads generated files and the CI fixture only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0507_restrict_web_browser_api_roles';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PROTECTED_TABLES = ['public.web_browser_authorities', 'public.web_browser_continuations'];
const REVOKED_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
];

type JournalEntry = { idx: number; when: number; tag: string };

function readJournal(migrationsDir: string): { entries: JournalEntry[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: JournalEntry[] };
}

describe('web browser API roles migration', () => {
  it('revokes all privileges from PUBLIC and every API or reader role', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');

    expect(sql).toMatch(
      /REVOKE ALL ON TABLE public\.web_browser_authorities, public\.web_browser_continuations FROM PUBLIC RESTRICT;/
    );

    const rolesMatch = /FOREACH\s+\w+\s+IN ARRAY ARRAY\[([^\]]*)\]/i.exec(sql);
    if (!rolesMatch?.[1]) throw new Error('migration does not declare a role array');
    const roles = rolesMatch[1]
      .split(',')
      .map(role => role.trim().replace(/^'|'$/g, ''))
      .filter(Boolean);
    expect(roles).toEqual(REVOKED_ROLES);

    expect(sql).toMatch(/IF pg_catalog\.to_regrole\(\w+\) IS NOT NULL THEN/);
    expect(sql).toContain(
      "EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM %I RESTRICT', browser_role);"
    );
    for (const table of PROTECTED_TABLES) {
      expect(sql).toContain(table);
    }
    expect(sql).not.toMatch(/ENABLE ROW LEVEL SECURITY/i);
  });

  it('appends a newer journal entry chained from the previous snapshot', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal(migrationsDir);
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(507);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string; tables: Record<string, unknown> };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as { id: string; prevId: string; tables: Record<string, unknown> };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables).toEqual(previousSnapshot.tables);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const latest = readJournal(migrationsDir).entries.at(-1);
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

  it('seeds Supabase default privileges around the migration that creates the tables', () => {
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
    const seedAnchor = script.indexOf('0391_burly_texas_twister');
    expect(seedAnchor).toBeGreaterThan(-1);
    const seedLine = script.indexOf(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role',
      seedAnchor
    );
    expect(seedLine).toBeGreaterThan(seedAnchor);
    const seedBlockEnd = script.indexOf('\n      fi', seedAnchor);
    expect(seedLine).toBeLessThan(seedBlockEnd);

    const revokeAnchor = script.indexOf('*_uts_guided_subject_write_fence');
    expect(revokeAnchor).toBeGreaterThan(-1);
    const revokeLine = script.indexOf(
      'REVOKE ALL ON TABLES FROM anon, authenticated, service_role',
      revokeAnchor
    );
    expect(revokeLine).toBeGreaterThan(revokeAnchor);

    // Default privileges must not leak past the migration that creates the
    // browser tables: revoke immediately after 0391 as well.
    const browserRevokeAnchor = script.indexOf(
      'if [[ "$tag" == 0391_burly_texas_twister || "$tag" == *_uts_guided_subject_write_fence ]]; then',
      seedAnchor
    );
    expect(browserRevokeAnchor).toBeGreaterThan(seedAnchor);
    const browserApplyLine = script.indexOf(
      'printf \'\\\\i /migrations/%s.sql\\n\' "$tag"',
      seedAnchor
    );
    expect(browserApplyLine).toBeGreaterThan(seedAnchor);
    expect(browserRevokeAnchor).toBeGreaterThan(browserApplyLine);
    const browserRevokeLine = script.indexOf(
      'REVOKE ALL ON TABLES FROM anon, authenticated, service_role',
      browserRevokeAnchor
    );
    expect(browserRevokeLine).toBeGreaterThan(browserRevokeAnchor);
  });
});
