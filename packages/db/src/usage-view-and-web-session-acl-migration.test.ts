/**
 * Guards the security_invoker flag and ACL hardening for
 * `public.microdollar_usage_view`, `public.play_integrity_decode_budget`,
 * `public.web_session_revoked_sessions`, and
 * `public.web_session_signout_attempts`.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0498_harden_usage_view_and_web_session_acl';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PROTECTED_RELATIONS = [
  'public.microdollar_usage_view',
  'public.play_integrity_decode_budget',
  'public.web_session_revoked_sessions',
  'public.web_session_signout_attempts',
] as const;
const RLS_TABLES = [
  'play_integrity_decode_budget',
  'web_session_revoked_sessions',
  'web_session_signout_attempts',
] as const;
const RESTRICTED_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
] as const;

type SnapshotTable = { isRLSEnabled?: boolean };
type SnapshotView = { with?: { securityInvoker?: boolean; security_invoker?: string } };
type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, SnapshotTable>;
  views: Record<string, SnapshotView>;
};

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf-8')) as T;
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

describe('usage view and web session ACL hardening migration', () => {
  it('declares security_invoker and RLS in the Drizzle schema and snapshot', () => {
    const snapshot = readJson<Snapshot>('migrations/meta/0498_snapshot.json');
    const latestSnapshot = readJson<Snapshot>('migrations/meta/0497_snapshot.json');
    const currentSchema = generateDrizzleJson(schema, snapshot.id) as unknown as Snapshot;

    expect(snapshot.prevId).toBe(latestSnapshot.id);
    expect(snapshot.id).not.toBe(latestSnapshot.id);
    expect(snapshot.views['public.microdollar_usage_view']?.with?.securityInvoker).toBe(true);
    expect(currentSchema.views['public.microdollar_usage_view']?.with?.securityInvoker).toBe(true);
    for (const table of RLS_TABLES) {
      expect(snapshot.tables[`public.${table}`]?.isRLSEnabled).toBe(true);
      expect(currentSchema.tables[`public.${table}`]?.isRLSEnabled).toBe(true);
    }
  });

  it('records the migration in the journal strictly after 0497', () => {
    const journal = readJson<{
      entries: { idx: number; when: number; tag: string }[];
    }>('migrations/meta/_journal.json');
    const entry = journal.entries.find(candidate => candidate.idx === 498);
    const previous = journal.entries.find(candidate => candidate.idx === 497);

    expect(entry?.tag).toBe(MIGRATION_TAG);
    expect(previous?.when).toBe(1797500002000);
    expect(entry?.when).toBeGreaterThan(1797500002000);
  });

  it('applies the generated DDL and then revokes access on every protected relation', () => {
    const sql = readRepoFile(`packages/db/src/migrations/${MIGRATION_FILE}`);

    expect(sql).toMatch(
      /ALTER VIEW "public"\."microdollar_usage_view" SET \(security_invoker = true\);/
    );
    for (const table of RLS_TABLES) {
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE (?:"public"\\.)?"${table}" ENABLE ROW LEVEL SECURITY;`)
      );
    }
    expect(sql).not.toMatch(/FORCE ROW LEVEL SECURITY/i);

    for (const relation of PROTECTED_RELATIONS) {
      expect(sql).toContain(`'${relation}'`);
    }
    for (const role of RESTRICTED_ROLES) {
      expect(sql).toContain(`'${role}'`);
    }
    expect(sql).toMatch(/REVOKE ALL ON TABLE %s FROM PUBLIC RESTRICT/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE %s FROM %I RESTRICT/);
    expect(sql).toContain('pg_catalog.to_regrole');
    expect(sql).toContain('pg_catalog.format');

    const revokeIndex = sql.indexOf('REVOKE ALL ON TABLE');
    expect(revokeIndex).toBeGreaterThan(sql.indexOf('security_invoker = true'));
    for (const table of RLS_TABLES) {
      expect(revokeIndex).toBeGreaterThan(sql.indexOf(`"${table}" ENABLE ROW LEVEL SECURITY`));
    }
  });

  it('keeps generated schema consistent with the 0498 snapshot', async () => {
    const snapshot = readJson<Parameters<typeof generateMigration>[0] & { id: string }>(
      'migrations/meta/0498_snapshot.json'
    );
    const currentSchema = generateDrizzleJson(schema, snapshot.id);
    const pending = await generateMigration(snapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('covers the protected relations, security_invoker, and RLS in the browser ACL matrix', () => {
    const protectedRelations = readRepoFile(
      'services/sts/sql/browser-acl/browser-protected-relations.sql'
    );
    const matrix = readRepoFile('services/sts/sql/browser-acl/browser-acl-matrix.sql');

    for (const relation of PROTECTED_RELATIONS) {
      const [, relationName] = relation.split('.');
      expect(protectedRelations).toContain(`('public', '${relationName}')`);
    }
    for (const prefix of ['web_browser_', 'web_session_', 'play_integrity_']) {
      expect(matrix).toContain(`starts_with(c.relname::text, '${prefix}')`);
    }
    expect(matrix).toContain("option_name = 'security_invoker'");
    expect(matrix).toContain('relrowsecurity');
    expect(matrix).toContain('relforcerowsecurity');
    for (const table of RLS_TABLES) {
      expect(matrix).toContain(`'public.${table}'::regclass`);
    }
  });

  it('keeps Supabase-style default table grants active across later migrations', () => {
    const script = readRepoFile('services/sts/sql/browser-acl/check-browser-acl.sh');

    expect(script).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
    );
    expect(script).not.toContain('REVOKE ALL ON TABLES FROM anon, authenticated, service_role');
  });
});
