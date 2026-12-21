/**
 * Guards the forward migration that revokes PUBLIC and Supabase API role
 * privileges on the owner-definer usage view and session/budget control tables.
 * Reads generated and repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0525_restrict_usage_view_and_session_budget_roles';
const PREVIOUS_TAG = '0524_operation_ledgers_code_review_operation_key_index';
const RELATIONS = [
  'public.microdollar_usage_view',
  'public.play_integrity_decode_budget',
  'public.web_session_revoked_sessions',
  'public.web_session_signout_attempts',
] as const;
const ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
] as const;
const SIMULATED_DEFAULT_PRIVILEGE_TAGS = [
  '0458_web_session_signout_attempts',
  '0476_drop_usage_metadata_token_limit_and_prompt_length',
  '0477_web_session_revocation_and_play_budget',
] as const;

const migrationsDir = path.join(__dirname, 'migrations');
const browserAclDir = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'services',
  'sts',
  'sql',
  'browser-acl'
);

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

function parseTableList(fragment: string): string[] {
  return fragment
    .split(',')
    .map(table => table.trim())
    .filter(table => table.length > 0)
    .sort();
}

describe('usage view and session/budget Supabase roles migration', () => {
  it('appends after 0524 with a linked snapshot', () => {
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

  it('revokes PUBLIC and API role privileges on the view and session/budget tables', () => {
    const sql = readMigrationSql();

    const publicRevokes = [...sql.matchAll(/REVOKE ALL ON TABLE ([^;]+?) FROM PUBLIC RESTRICT;/g)];
    expect(publicRevokes).toHaveLength(1);
    expect(parseTableList(publicRevokes[0]?.[1] ?? '')).toEqual([...RELATIONS].sort());

    const roleLoop = sql.match(/FOREACH restricted_role IN ARRAY ARRAY\[([^\]]+)\] LOOP/);
    expect(roleLoop).not.toBeNull();
    const loopRoles = [...(roleLoop?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(loopRoles.sort()).toEqual([...ROLES].sort());

    expect(sql).toContain('IF pg_catalog.to_regrole(restricted_role) IS NOT NULL THEN');
    const formatRevoke = sql.match(
      /pg_catalog\.format\('REVOKE ALL ON TABLE ([^']+?) FROM %I RESTRICT', restricted_role\)/
    );
    expect(formatRevoke).not.toBeNull();
    expect(parseTableList(formatRevoke?.[1] ?? '')).toEqual([...RELATIONS].sort());

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments).not.toMatch(/\b(GRANT|CREATE|DROP|ALTER)\b/i);
  });

  it('leaves the historical migrations untouched', () => {
    const signoutSql = fs.readFileSync(
      path.join(migrationsDir, '0458_web_session_signout_attempts.sql'),
      'utf-8'
    );
    expect(signoutSql).toContain('CREATE TABLE "web_session_signout_attempts"');
    expect(signoutSql).not.toMatch(/\bREVOKE\b/i);

    const usageViewSql = fs.readFileSync(
      path.join(migrationsDir, '0476_drop_usage_metadata_token_limit_and_prompt_length.sql'),
      'utf-8'
    );
    expect(usageViewSql).toContain('DROP VIEW IF EXISTS "public"."microdollar_usage_view"');
    expect(usageViewSql).toContain('CREATE VIEW "public"."microdollar_usage_view" AS (');
    expect(usageViewSql).not.toMatch(/\bREVOKE\b/i);

    const revocationSql = fs.readFileSync(
      path.join(migrationsDir, '0477_web_session_revocation_and_play_budget.sql'),
      'utf-8'
    );
    expect(revocationSql).toContain('CREATE TABLE "play_integrity_decode_budget"');
    expect(revocationSql).toContain('CREATE TABLE "web_session_revoked_sessions"');
    expect(revocationSql).not.toMatch(/\bREVOKE\b/i);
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

  it('keeps the relations guarded by the browser ACL check', () => {
    const protectedRelations = fs.readFileSync(
      path.join(browserAclDir, 'browser-protected-relations.sql'),
      'utf-8'
    );
    for (const relation of RELATIONS) {
      const relationName = relation.slice('public.'.length);
      expect(protectedRelations).toContain(`('public', '${relationName}')`);
    }

    const matrix = fs.readFileSync(path.join(browserAclDir, 'browser-acl-matrix.sql'), 'utf-8');
    expect(matrix).toContain("starts_with(c.relname::text, 'web_session_')");
  });

  it('simulates Supabase default privileges around 0458, 0476, and 0477', () => {
    const script = fs.readFileSync(path.join(browserAclDir, 'check-browser-acl.sh'), 'utf-8');

    const tagCondition = SIMULATED_DEFAULT_PRIVILEGE_TAGS.map(tag => `"$tag" == ${tag}`).join(
      ' || '
    );
    const escapedCondition = tagCondition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const grantBlock = new RegExp(
      `if \\[\\[ ${escapedCondition} \\]\\]; then\\s+echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'\\s+fi`
    );
    const revokeBlock = new RegExp(
      `if \\[\\[ ${escapedCondition} \\]\\]; then\\s+echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'\\s+fi`
    );

    const grantMatch = grantBlock.exec(script);
    const revokeMatch = revokeBlock.exec(script);
    expect(grantMatch).not.toBeNull();
    expect(revokeMatch).not.toBeNull();

    const grantIndex = grantMatch?.index ?? -1;
    const includeIndex = script.indexOf('printf \'\\\\i /migrations/%s.sql\\n\' "$tag"');
    const revokeIndex = revokeMatch?.index ?? -1;
    expect(grantIndex).toBeGreaterThanOrEqual(0);
    expect(includeIndex).toBeGreaterThan(grantIndex);
    expect(revokeIndex).toBeGreaterThan(includeIndex);

    const existingBlocks = [
      ...script.matchAll(
        /if \[\[ "\$tag" == 0391_burly_texas_twister \]\]; then\n([\s\S]*?)\n\s*fi/g
      ),
    ].map(match => match[1] ?? '');
    expect(existingBlocks).toHaveLength(2);
    expect(existingBlocks[0]).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
    );
    expect(existingBlocks[1]).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
    );
  });
});
