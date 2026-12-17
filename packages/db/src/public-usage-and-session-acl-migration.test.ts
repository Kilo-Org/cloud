import { describe, expect, it } from '@jest/globals';
import { getTableConfig, getViewConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0486_harden_usage_view_and_web_session_acl';
const RLS_TABLES = [
  'play_integrity_decode_budget',
  'web_session_revoked_sessions',
  'web_session_signout_attempts',
] as const;
const PROTECTED_RELATIONS = ['microdollar_usage_view', ...RLS_TABLES] as const;
const REVOKE_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
] as const;

function readFile(...segments: string[]): string {
  return fs.readFileSync(path.join(__dirname, ...segments), 'utf-8');
}

function journalEntries(): { idx: number; tag: string }[] {
  return JSON.parse(readFile('migrations', 'meta', '_journal.json')).entries as {
    idx: number;
    tag: string;
  }[];
}

type SecurityConfig = {
  with?: { securityInvoker?: boolean };
};

describe('usage view and web session ACL hardening migration', () => {
  it('declares security_invoker and RLS in schema', () => {
    const view = getViewConfig(schema.microdollar_usage_view) as unknown as SecurityConfig;
    expect(view.with?.securityInvoker).toBe(true);

    for (const table of [
      schema.play_integrity_decode_budget,
      schema.web_session_revoked_sessions,
      schema.web_session_signout_attempts,
    ]) {
      const config = getTableConfig(table);
      expect(config.enableRLS).toBe(true);
    }
  });

  it('ships a forward migration that enables RLS and revokes API role access', () => {
    const entries = journalEntries();
    expect(entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const sql = readFile('migrations', `${MIGRATION_TAG}.sql`);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());

    for (const table of RLS_TABLES) {
      expect(tokens).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
    }

    const normalizedSql = sql.replace(/\s+/g, ' ');
    const viewChanges = [
      ['ALTER VIEW "public"."microdollar_usage_view"', 'SET (security_invoker = true);'].join(' '),
      ['CREATE VIEW "public"."microdollar_usage_view"', 'WITH (security_invoker = true)'].join(' '),
    ].map(statement => normalizedSql.indexOf(statement));
    const viewChange = Math.max(...viewChanges);
    expect(viewChange).toBeGreaterThanOrEqual(0);

    const revokes = sql.match(/REVOKE ALL ON TABLE[^;]+;/gi) ?? [];
    expect(
      revokes.some(statement =>
        PROTECTED_RELATIONS.every(relation => statement.includes(`public.${relation}`))
      )
    ).toBe(true);
    expect(revokes.some(statement => statement.includes('FROM PUBLIC RESTRICT'))).toBe(true);
    expect(sql).toContain('pg_catalog.to_regrole(');
    for (const role of REVOKE_ROLES) expect(sql).toContain(`'${role}'`);
    expect(sql).not.toMatch(/CREATE\s+POLICY|DISABLE\s+ROW\s+LEVEL\s+SECURITY/i);

    const firstRevoke = normalizedSql.indexOf('REVOKE ALL ON TABLE');
    expect(firstRevoke).toBeGreaterThan(viewChange);
  });

  it('keeps the migration snapshot and journal aligned with the schema', async () => {
    const entries = journalEntries();
    const latest = entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);
    const previous = entries.at(-2);
    if (!previous) throw new Error('missing previous journal entry');

    const snapshotPath = path.join(
      'migrations',
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const previousSnapshotPath = path.join(
      'migrations',
      'meta',
      `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(readFile(snapshotPath)) as {
      id: string;
      prevId: string;
      tables: Record<string, { isRLSEnabled?: boolean }>;
      views: Record<string, { with?: { securityInvoker?: boolean } }>;
    };
    const previousSnapshot = JSON.parse(readFile(previousSnapshotPath)) as { id: string };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    for (const table of RLS_TABLES) {
      expect(snapshot.tables[`public.${table}`]?.isRLSEnabled).toBe(true);
    }
    expect(snapshot.views['public.microdollar_usage_view']?.with?.securityInvoker).toBe(true);

    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      readFile(snapshotPath)
    );
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);
    expect(pending).toEqual([]);
  });

  it('extends browser ACL scripts and keeps Supabase defaults enabled', () => {
    const protectedRelations = readFile(
      '..',
      '..',
      '..',
      'services',
      'sts',
      'sql',
      'browser-acl',
      'browser-protected-relations.sql'
    );
    const matrix = readFile(
      '..',
      '..',
      '..',
      'services',
      'sts',
      'sql',
      'browser-acl',
      'browser-acl-matrix.sql'
    );
    const checkScript = readFile(
      '..',
      '..',
      '..',
      'services',
      'sts',
      'sql',
      'browser-acl',
      'check-browser-acl.sh'
    );

    for (const relation of PROTECTED_RELATIONS) {
      expect(protectedRelations).toContain(`('public', '${relation}')`);
    }
    expect(matrix).toContain("starts_with(c.relname::text, 'web_browser_')");
    expect(matrix).toContain("starts_with(c.relname::text, 'web_session_')");
    expect(matrix).toContain('security_invoker');
    expect(matrix).toContain('c.relrowsecurity');
    for (const table of RLS_TABLES) expect(matrix).toContain(`'${table}'`);
    expect(matrix).toContain('SET LOCAL search_path = pg_catalog;');

    expect(checkScript).toContain('0458_web_session_signout_attempts');
    const lastGrant = checkScript.lastIndexOf(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT'
    );
    const lastRevoke = checkScript.lastIndexOf(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES'
    );
    expect(lastGrant).toBeGreaterThan(lastRevoke);
  });
});
