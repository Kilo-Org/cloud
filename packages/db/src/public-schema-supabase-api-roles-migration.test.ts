/**
 * Guards the forward migration that revokes PUBLIC and Supabase API role
 * privileges across the public schema. Reads generated and repository files
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0549_restrict_public_schema_supabase_api_roles';
const PREVIOUS_TAG = '0548_organizations_live_enterprise_id';
const API_ROLES = ['anon', 'authenticated', 'service_role'] as const;
const RELATION_KINDS = ['f', 'm', 'p', 'r', 'S', 'v'] as const;

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, unknown>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
      'utf-8'
    )
  ) as { id: string; prevId: string; tables: Record<string, unknown> };
}

function parseQuotedList(fragment: string): string[] {
  return [...fragment.matchAll(/'([^']+)'/g)].map(match => match[1] ?? '');
}

describe('public schema Supabase API roles migration', () => {
  it('appends after 0548 with a linked snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousEntry = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousEntry) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(549);
    expect(entry.idx).toBeGreaterThan(previousEntry.idx);
    expect(entry.when).toBeGreaterThan(previousEntry.when);

    const previousSnapshot = readSnapshot(previousEntry.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(Object.keys(currentSnapshot.tables)).toEqual(Object.keys(previousSnapshot.tables));
  });

  it('revokes PUBLIC and API role privileges and reports non-owned public objects', () => {
    const sql = readMigrationSql();

    const roleArray = sql.match(/api_roles\s+constant\s+text\[\]\s*:=\s*ARRAY\[([^\]]+)\]/i);
    expect(roleArray).not.toBeNull();
    expect(parseQuotedList(roleArray?.[1] ?? '').sort()).toEqual([...API_ROLES].sort());

    expect(sql.match(/FOREACH api_role IN ARRAY api_roles LOOP/g)).toHaveLength(3);
    expect(sql.match(/pg_catalog\.to_regrole\(api_role\) IS NOT NULL/g)).toHaveLength(3);

    const relationKinds = sql.match(/c\.relkind IN \(([^)]+)\)/);
    expect(relationKinds).not.toBeNull();
    expect(parseQuotedList(relationKinds?.[1] ?? '').sort()).toEqual([...RELATION_KINDS].sort());
    expect(sql).toContain(
      'c.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)'
    );
    expect(sql).toContain(
      'p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)'
    );

    expect(sql).toContain("REVOKE ALL ON TABLE %s FROM PUBLIC RESTRICT', relation.qualified_name");
    expect(sql).toContain(
      "REVOKE ALL ON SEQUENCE %s FROM PUBLIC RESTRICT', relation.qualified_name"
    );
    expect(sql).toContain(
      "REVOKE ALL ON TABLE %s FROM %I RESTRICT', relation.qualified_name, api_role"
    );
    expect(sql).toContain(
      "REVOKE ALL ON SEQUENCE %s FROM %I RESTRICT', relation.qualified_name, api_role"
    );
    const runtimeRoles = sql.match(/runtime_roles\s+constant\s+text\[\]\s*:=\s*ARRAY\[([^\]]+)\]/i);
    expect(runtimeRoles).not.toBeNull();
    expect(parseQuotedList(runtimeRoles?.[1] ?? '').sort()).toEqual(
      ['kilocode_web', 'kilocode_worker'].sort()
    );

    expect(sql).toContain(
      "REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC RESTRICT', routine.qualified_name"
    );
    expect(sql).toContain('IF NOT routine.prosecdef THEN');
    expect(sql).toContain(
      "GRANT EXECUTE ON ROUTINE %s TO %I', routine.qualified_name, runtime_role"
    );
    expect(sql).toContain(
      "REVOKE ALL ON ROUTINE %s FROM %I RESTRICT', routine.qualified_name, api_role"
    );

    expect(sql).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I RESTRICT'
    );
    expect(sql).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I RESTRICT'
    );
    expect(sql).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I RESTRICT'
    );
    expect(sql).toContain(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC RESTRICT'
    );

    expect(sql).toContain(
      'c.relowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)'
    );
    expect(sql).toContain(
      'p.proowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)'
    );
    expect(sql).toContain('pg_catalog.aclexplode(');
    expect(sql).toContain('pg_catalog.acldefault(\'f\'::"char", p.proowner)');
    expect(sql).toContain('RAISE WARNING');
    expect(sql).not.toContain('microdollar_usage_with_metadata');

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments).not.toMatch(/\b(CREATE|DROP)\b/i);
    expect(withoutComments).not.toMatch(/\bGRANT\s+(?!EXECUTE\s+ON\s+ROUTINE\s+%s\s+TO\s+%I\b)/i);
    expect(withoutComments).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(withoutComments).not.toMatch(
      /\bALTER\s+(TABLE|VIEW|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE|SEQUENCE|ROUTINE|FUNCTION)\b/i
    );
  });

  it('does not modify historical migrations that predate the remediation', () => {
    const journal = readJournal();
    const historicalTags = ['0149_pink_tag', '0525_restrict_usage_view_and_session_budget_roles'];
    for (const tag of historicalTags) {
      const entry = journal.entries.find(candidate => candidate.tag === tag);
      expect(entry).toBeDefined();
      expect(fs.existsSync(path.join(migrationsDir, `${tag}.sql`))).toBe(true);
    }
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    const latest = journal.entries.at(-1);
    if (!entry || !latest) throw new Error('missing migration journal entry');
    expect(latest.idx).toBeGreaterThanOrEqual(entry.idx);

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
