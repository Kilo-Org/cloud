/**
 * Guards the access controls on `public.microdollar_usage_view` and the web
 * session / Play Integrity budget tables. Like `migration-journal.test.ts` this
 * reads the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0507_restrict_usage_view_and_web_session_tables';
const PREVIOUS_TAG = '0506_user_avatars_and_avatar_edited_at';
const PROTECTED_TABLES = [
  'web_session_signout_attempts',
  'web_session_revoked_sessions',
  'play_integrity_decode_budget',
] as const;
const REVOKED_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
] as const;

type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, { isRLSEnabled?: boolean }>;
  views: Record<string, { with?: { securityInvoker?: boolean } }>;
};

function readSnapshot(migrationsDir: string, idx: number): Snapshot {
  const file = path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`);
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as Snapshot;
}

describe('microdollar usage view and web session access control migration', () => {
  it('declares security_invoker on the view and enables RLS on protected tables', () => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema) as unknown as Snapshot;
    expect(currentSchema.views['public.microdollar_usage_view']?.with).toEqual({
      securityInvoker: true,
    });
    for (const table of PROTECTED_TABLES) {
      expect(currentSchema.tables[`public.${table}`]?.isRLSEnabled).toBe(true);
    }
  });

  it('links the 0507 snapshot to 0506 and has no pending schema diff', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };

    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    if (!entry) throw new Error('missing 0507 journal entry');
    expect(entry.idx).toBe(507);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const snapshot = readSnapshot(migrationsDir, 507);
    const previousSnapshot = readSnapshot(migrationsDir, 506);
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.views['public.microdollar_usage_view']?.with).toEqual({
      securityInvoker: true,
    });
    for (const table of PROTECTED_TABLES) {
      expect(snapshot.tables[`public.${table}`]?.isRLSEnabled).toBe(true);
    }

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${entry.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- drizzle-kit API types
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('enables security_invoker and RLS, revokes broad roles, and preserves runtime access', () => {
    const sql = fs.readFileSync(
      path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`),
      'utf-8'
    );
    expect(sql).toContain(
      'ALTER VIEW "public"."microdollar_usage_view" SET (security_invoker = true);'
    );
    for (const table of PROTECTED_TABLES) {
      expect(sql).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
    }
    expect(sql).toMatch(/REVOKE ALL ON TABLE[\s\S]*FROM PUBLIC RESTRICT/);
    for (const role of REVOKED_ROLES) {
      expect(sql).toContain(`'${role}'`);
    }
    expect(sql).toContain('GRANT SELECT ON TABLE public.microdollar_usage_view TO %I');
    expect(sql).toContain('DROP POLICY IF EXISTS %I ON public.%I');
    expect(sql).toContain(
      'CREATE POLICY %I ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)'
    );
    expect(sql).not.toMatch(/(?:CREATE|DROP) POLICY[^\n]*ON TABLE/);
    expect(sql).toContain(
      "ARRAY['web_session_signout_attempts', 'web_session_revoked_sessions', 'play_integrity_decode_budget']"
    );
    expect(sql).toContain('pg_catalog.pg_roles');
  });

  it('teaches the STS privilege check about the protected relations and roles', () => {
    const aclDir = path.join(__dirname, '..', '..', '..', 'services', 'sts', 'sql', 'browser-acl');
    const protectedRelations = fs.readFileSync(
      path.join(aclDir, 'browser-protected-relations.sql'),
      'utf-8'
    );
    for (const relation of ['microdollar_usage_view', ...PROTECTED_TABLES]) {
      expect(protectedRelations).toContain(`('public', '${relation}')`);
    }

    const matrix = fs.readFileSync(path.join(aclDir, 'browser-acl-matrix.sql'), 'utf-8');
    expect(matrix).toContain("starts_with(c.relname::text, 'web_session_')");
    expect(matrix).toContain('relrowsecurity');
    expect(matrix).toContain("option_name = 'security_invoker'");

    const checkScript = fs.readFileSync(path.join(aclDir, 'check-browser-acl.sh'), 'utf-8');
    expect(checkScript).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
    );
    expect(checkScript).not.toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
    );
  });
});
