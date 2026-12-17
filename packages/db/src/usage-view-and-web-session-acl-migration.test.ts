/**
 * Guards the privilege hardening for `public.microdollar_usage_view` and the
 * web session / Play Integrity budget tables. Like `schema.test.ts` this reads
 * the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0501_harden_usage_view_and_web_session_acl';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USAGE_VIEW = 'public.microdollar_usage_view';
const RLS_TABLES = [
  'public.play_integrity_decode_budget',
  'public.web_session_revoked_sessions',
  'public.web_session_signout_attempts',
] as const;
const PROTECTED_RELATIONS = [USAGE_VIEW, ...RLS_TABLES] as const;
const RESTRICTED_ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
] as const;

type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, { isRLSEnabled: boolean }>;
  views: Record<string, { with?: { securityInvoker?: boolean } }>;
};

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readBrowserAclFile(name: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../services/sts/sql/browser-acl', name),
    'utf-8'
  );
}

describe('usage view and web session ACL migration', () => {
  it('declares security_invoker on the view and RLS on the tables in the schema', () => {
    const generated = generateDrizzleJson(
      schema,
      '00000000-0000-0000-0000-000000000000'
    ) as unknown as Snapshot;

    expect(generated.views[USAGE_VIEW]?.with).toEqual({ securityInvoker: true });
    for (const table of RLS_TABLES) {
      expect(generated.tables[table]?.isRLSEnabled).toBe(true);
    }
  });

  it('hardens the view and tables before revoking PUBLIC and API role access', () => {
    const sql = readMigrationSql();

    const viewStatementAt = sql.search(
      /ALTER\s+VIEW\s+"?public"?\."?microdollar_usage_view"?\s+SET\s*\(\s*security_invoker\s*=\s*true\s*\)/i
    );
    expect(viewStatementAt).toBeGreaterThanOrEqual(0);

    for (const table of RLS_TABLES) {
      const tableName = table.replace('public.', '');
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE\\s+"?${tableName}"?\\s+ENABLE ROW LEVEL SECURITY`, 'i')
      );
    }

    const revokeBlock = /DO \$\$[\s\S]*?END \$\$;/.exec(sql)?.[0] ?? '';
    expect(revokeBlock).not.toBe('');
    expect(revokeBlock).toMatch(/to_regrole\(restricted_role\) IS NOT NULL/i);

    const publicRevoke = /REVOKE ALL ON TABLE\s+([\s\S]*?)\s+FROM PUBLIC RESTRICT/i.exec(
      revokeBlock
    );
    expect(publicRevoke).not.toBeNull();
    for (const relation of PROTECTED_RELATIONS) {
      expect(publicRevoke?.[1] ?? '').toContain(relation);
    }

    const dynamicRevoke = /'REVOKE ALL ON TABLE\s+([\s\S]*?)\s+FROM %I RESTRICT'/i.exec(
      revokeBlock
    );
    expect(dynamicRevoke).not.toBeNull();
    for (const relation of PROTECTED_RELATIONS) {
      expect(dynamicRevoke?.[1] ?? '').toContain(relation);
    }

    const roleArray = /IN ARRAY ARRAY\s*\[([\s\S]*?)\]\s*LOOP/i.exec(revokeBlock);
    expect(roleArray).not.toBeNull();
    const roles = [...(roleArray?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(roles).toEqual([...RESTRICTED_ROLES]);

    expect(sql.indexOf(revokeBlock)).toBeGreaterThan(viewStatementAt);
  });

  it('keeps the migration snapshot chain consistent with the schema', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const metaDir = path.join(migrationsDir, 'meta');
    const journal = JSON.parse(fs.readFileSync(path.join(metaDir, '_journal.json'), 'utf-8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };

    const latest = journal.entries.at(-1);
    const previous = journal.entries.at(-2);
    if (!latest || !previous) throw new Error('journal is missing recent entries');
    expect(latest.tag).toBe(MIGRATION_TAG);
    expect(latest.idx).toBe(previous.idx + 1);
    for (const entry of journal.entries.slice(0, -1)) {
      expect(latest.when).toBeGreaterThan(entry.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(metaDir, `${previous.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as Snapshot;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const latestSnapshot: Parameters<typeof generateMigration>[0] & Snapshot = JSON.parse(
      fs.readFileSync(
        path.join(metaDir, `${latest.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    );
    expect(latestSnapshot.prevId).toBe(previousSnapshot.id);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('extends browser ACL checks and Supabase default grants to the hardened relations', () => {
    const protectedRelations = readBrowserAclFile('browser-protected-relations.sql');
    for (const relation of PROTECTED_RELATIONS) {
      const [schemaName, relationName] = relation.split('.');
      expect(protectedRelations).toContain(`('${schemaName}', '${relationName}')`);
    }

    const matrix = readBrowserAclFile('browser-acl-matrix.sql');
    expect(matrix).toMatch(/starts_with\(c\.relname::text,\s*'web_browser_'\)/);
    expect(matrix).toMatch(/starts_with\(c\.relname::text,\s*'web_session_'\)/);
    expect(matrix).toContain('security_invoker');
    expect(matrix).toContain('microdollar_usage_view');
    expect(matrix).toContain('relrowsecurity');
    for (const table of RLS_TABLES) {
      expect(matrix).toContain(table.replace('public.', ''));
    }
    const matrixLines = matrix.split('\n');
    const beginAt = matrixLines.findIndex(line => line.trim() === 'BEGIN;');
    const firstStatement = matrixLines
      .slice(beginAt + 1)
      .find(line => line.trim() !== '' && !line.trim().startsWith('--'));
    expect(firstStatement?.trim()).toBe('SET LOCAL search_path = pg_catalog;');
    expect(matrix).not.toMatch(/(?<!pg_catalog\.)\bformat\(/);

    const checkScript = readBrowserAclFile('check-browser-acl.sh');
    expect(checkScript).toMatch(
      /if \[\[ "\$tag" == 0458_web_session_signout_attempts \]\]; then\s+echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'/
    );

    const journal = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf-8')
    ) as { entries: { tag: string }[] };
    const hardenedStart = journal.entries.findIndex(entry =>
      entry.tag.startsWith('0458_web_session_signout_attempts')
    );
    expect(hardenedStart).toBeGreaterThanOrEqual(0);

    const toTagRegex = (pattern: string) =>
      new RegExp(
        `^${pattern
          .trim()
          .split('*')
          .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`
      );
    const revokeBranches = [
      ...checkScript.matchAll(
        /if \[\[ "\$tag" == ([^\]]+?) \]\]; then\s+echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES/g
      ),
    ];
    for (const [, pattern] of revokeBranches) {
      const regex = toTagRegex(pattern);
      expect(journal.entries.slice(hardenedStart).some(entry => regex.test(entry.tag))).toBe(false);
    }
  });
});
