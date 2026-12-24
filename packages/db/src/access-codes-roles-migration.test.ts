/**
 * Guards the forward migration that revokes PUBLIC and API/reader role
 * privileges on the one-time access code table. Reads generated and
 * repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';

import * as schema from './schema';

const MIGRATION_TAG = '0563_restrict_access_codes_roles';
const PREVIOUS_TAG = '0562_usage_v2_organization_index';
const RELATION = 'public.kiloclaw_access_codes';
const ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'kilo_lease_replica_read',
  'uts_reader',
  'kilocode_internal_read_proxy',
  'session_sync_reader',
] as const;
const RUNTIME_ROLES = ['kilocode_web', 'kilocode_worker'] as const;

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

describe('access codes restricted roles migration', () => {
  it('appends after 0562 with a linked snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousEntry = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousEntry) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(previousEntry.idx + 1);
    expect(entry.when).toBeGreaterThan(previousEntry.when);
    expect(journal.entries.at(-1)?.tag).toBe(MIGRATION_TAG);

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
    expect(currentSnapshot.tables).toHaveProperty(['public.kiloclaw_access_codes']);
  });

  it('revokes PUBLIC and restricted role privileges on the access code table', () => {
    const sql = readMigrationSql();

    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.kiloclaw_access_codes FROM PUBLIC RESTRICT;/);

    const roleLoop = sql.match(/FOREACH restricted_role IN ARRAY ARRAY\[([^\]]+)\] LOOP/);
    expect(roleLoop).not.toBeNull();
    const loopRoles = [...(roleLoop?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(loopRoles.sort()).toEqual([...ROLES].sort());

    expect(sql).toContain('IF pg_catalog.to_regrole(restricted_role) IS NOT NULL THEN');
    expect(sql).toContain(
      "EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.kiloclaw_access_codes FROM %I RESTRICT', restricted_role);"
    );

    for (const runtimeRole of RUNTIME_ROLES) {
      expect(loopRoles).not.toContain(runtimeRole);
    }

    const withoutComments = sql.replace(/--.*$/gm, '');
    expect(withoutComments).not.toMatch(/\b(GRANT|CREATE|DROP|ALTER)\b/i);
  });

  it('leaves the historical access code migration untouched', () => {
    const historicalSql = fs.readFileSync(
      path.join(migrationsDir, '0011_fair_galactus.sql'),
      'utf-8'
    );
    expect(historicalSql).toContain('CREATE TABLE "kiloclaw_access_codes"');
    expect(historicalSql).not.toMatch(/\bREVOKE\b/i);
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

  it('keeps the access code table guarded by the browser ACL check', () => {
    const protectedRelations = fs.readFileSync(
      path.join(browserAclDir, 'browser-protected-relations.sql'),
      'utf-8'
    );
    const relationName = RELATION.slice('public.'.length);
    expect(protectedRelations).toContain(`('public', '${relationName}')`);
  });
});
