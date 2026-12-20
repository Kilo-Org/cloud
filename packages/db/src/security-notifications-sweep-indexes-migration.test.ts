/**
 * Guards the concurrent partial indexes added for the Security Notification
 * sweep:
 * - `idx_security_finding_notifications_pending_created_at_id` on
 *   `security_finding_notifications (created_at, id) WHERE status = 'pending'`
 * - `idx_security_findings_org_open_sla_due_at` on
 *   `security_findings (owned_by_organization_id, sla_due_at, id)`
 * - `idx_security_findings_user_open_sla_due_at` on
 *   `security_findings (owned_by_user_id, sla_due_at, id)`
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0543_security_notifications_sweep_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string | undefined, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => (column as { name: string }).name),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('security notification sweep partial indexes', () => {
  it('declares the three sweep indexes as concurrent partial indexes', () => {
    const notifications = indexDefinitions(schema.security_finding_notifications);
    const findings = indexDefinitions(schema.security_findings);

    const pending = notifications.get('idx_security_finding_notifications_pending_created_at_id');
    expect(pending?.columns).toEqual(['created_at', 'id']);
    expect(pending?.unique).toBe(false);
    expect(pending?.concurrently).toBe(true);
    expect(pending?.where?.params).toEqual([]);
    expect(pending?.where?.sql).toBe('"security_finding_notifications"."status" = \'pending\'');

    const org = findings.get('idx_security_findings_org_open_sla_due_at');
    expect(org?.columns).toEqual(['owned_by_organization_id', 'sla_due_at', 'id']);
    expect(org?.unique).toBe(false);
    expect(org?.concurrently).toBe(true);
    expect(org?.where?.params).toEqual([]);
    expect(org?.where?.sql).toBe(
      '"security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL'
    );

    const user = findings.get('idx_security_findings_user_open_sla_due_at');
    expect(user?.columns).toEqual(['owned_by_user_id', 'sla_due_at', 'id']);
    expect(user?.unique).toBe(false);
    expect(user?.concurrently).toBe(true);
    expect(user?.where?.params).toEqual([]);
    expect(user?.where?.sql).toBe(
      '"security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL'
    );
  });

  it('keeps the existing pending and staged notification indexes unchanged', () => {
    const notifications = indexDefinitions(schema.security_finding_notifications);
    expect(notifications.get('idx_security_finding_notifications_pending')?.columns).toEqual([
      'next_attempt_at',
      'created_at',
      'id',
    ]);
    expect(notifications.get('idx_security_finding_notifications_staged')?.columns).toEqual([
      'created_at',
      'id',
    ]);
    const pendingIndex = notifications.get('idx_security_finding_notifications_pending');
    expect(pendingIndex?.concurrently ?? false).toBe(false);
    const stagedIndex = notifications.get('idx_security_finding_notifications_staged');
    expect(stagedIndex?.concurrently ?? false).toBe(false);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_open_sla_due_at";',
      'CREATE INDEX CONCURRENTLY "idx_security_findings_org_open_sla_due_at" ON "security_findings" USING btree ("owned_by_organization_id","sla_due_at","id") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_open_sla_due_at";',
      'CREATE INDEX CONCURRENTLY "idx_security_findings_user_open_sla_due_at" ON "security_findings" USING btree ("owned_by_user_id","sla_due_at","id") WHERE "security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_finding_notifications_pending_created_at_id";',
      'CREATE INDEX CONCURRENTLY "idx_security_finding_notifications_pending_created_at_id" ON "security_finding_notifications" USING btree ("created_at","id") WHERE "security_finding_notifications"."status" = \'pending\';',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });
});
