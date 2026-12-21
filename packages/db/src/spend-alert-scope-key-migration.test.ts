/**
 * Verifies the data-only migration that brings legacy organization spend-alert
 * scope keys in line with the canonical lowercase key the application reads.
 * Reads generated and repository files only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0545_normalize_spend_alert_scope_keys';
const PREVIOUS_TAG = '0544_operation_ledgers_hosted_delete_due_index';

const migrationsDir = path.join(__dirname, 'migrations');

function readJournal(): { entries: { idx: number; when: number; tag: string }[] } {
  return JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readSnapshot(idx: number): { id: string; prevId: string; tables: unknown } {
  return JSON.parse(
    fs.readFileSync(
      path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
      'utf-8'
    )
  ) as { id: string; prevId: string; tables: unknown };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('spend alert scope key normalization migration', () => {
  it('appends after 0544 with a linked, schema-neutral snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previousEntry = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    if (!previousEntry) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(previousEntry.idx + 1);
    expect(entry.when).toBeGreaterThan(previousEntry.when);

    const previousSnapshot = readSnapshot(previousEntry.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables).toEqual(previousSnapshot.tables);
  });

  it('normalizes organization keys from the organization row and leaves personal keys alone', () => {
    const statements = readMigrationSql()
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    expect(statements).toHaveLength(2);

    const [dedupe, normalize] = statements;
    expect(dedupe).toMatch(/DELETE FROM spend_alert_settings/);
    expect(dedupe).toMatch(/PARTITION BY organization_id/);
    expect(dedupe).toMatch(/scope_key = 'org:' \|\| organization_id::text/);
    expect(dedupe).toMatch(/WHERE organization_id IS NOT NULL/);

    expect(normalize).toMatch(/UPDATE spend_alert_settings/);
    expect(normalize).toMatch(/SET scope_key = 'org:' \|\| organization_id::text/);
    expect(normalize).toMatch(/WHERE organization_id IS NOT NULL/);
    expect(normalize).toMatch(/scope_key <> 'org:' \|\| organization_id::text/);
    expect(readMigrationSql()).not.toMatch(/kilo_user_id|lower\(scope_key\)/);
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
});
