import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations, loadMigrations } from '../../scripts/migrator';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexPrunedBeforeRebuild,
  assertValidIndexesSkipped,
  fakeMigrationClient,
} from './migration-test-support';

const CREATE_CONCURRENT_RE =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+ON\s+(?:ONLY\s*)?"([^"]+)"\."([^"]+)"/i;
const DROP_CONCURRENT_RE =
  /^DROP\s+INDEX\s+CONCURRENTLY\s+(?:IF\s+EXISTS\s+)?"([^"]+)"(?:\."([^"]+)")?/i;

function stripSqlStringLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

function splitCleanStatements(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .map(chunk =>
      chunk
        .split('\n')
        .filter(line => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
    )
    .filter(Boolean);
}

describe('UTS concurrent index migrations', () => {
  it('keeps every concurrent-index migration valid, retry-safe, and migrator-compatible', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const migrations = await loadMigrations();
    const byName = new Map(migrations.map(m => [m.name, m]));

    let checked = 0;

    for (let index = 0; index < journal.entries.length; index++) {
      const entry = journal.entries[index];
      if (!entry) continue;

      const sql = await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
      const statements = splitCleanStatements(sql);
      if (
        !statements.some(statement => /\bCONCURRENTLY\b/i.test(stripSqlStringLiterals(statement)))
      ) {
        continue;
      }

      checked++;
      expect(entry.breakpoints, `${entry.tag} must enable breakpoints`).toBe(true);
      const previous = journal.entries[index - 1];
      if (previous) {
        expect(entry.when, `${entry.tag} timestamp must follow ${previous.tag}`).toBeGreaterThan(
          previous.when
        );
      }

      expect(statements.length, `${entry.tag} must have statements`).toBeGreaterThan(0);

      const createStatements: string[] = [];
      const createQualifieds: string[] = [];
      for (const statement of statements) {
        const noStrings = stripSqlStringLiterals(statement);
        expect(
          noStrings.replace(/;+\s*$/, '').includes(';'),
          `${entry.tag}: multiple statements share one breakpoint chunk`
        ).toBe(false);

        const createMatch = CREATE_CONCURRENT_RE.exec(statement);
        if (createMatch) {
          expect(createMatch[1], `${entry.tag}: must not use IF NOT EXISTS`).toBeUndefined();
          const indexName = createMatch[2] ?? '';
          const schemaName = createMatch[3] ?? '';
          createStatements.push(statement);
          createQualifieds.push(`"${schemaName}"."${indexName}"`);
          continue;
        }

        const dropMatch = DROP_CONCURRENT_RE.exec(statement);
        expect(
          dropMatch,
          `${entry.tag}: expected CREATE or DROP INDEX CONCURRENTLY statement`
        ).not.toBeNull();
      }

      const migration = byName.get(`drizzle/${entry.tag}.sql`);
      expect(migration, `${entry.tag} must load via loadMigrations()`).toBeDefined();
      if (!migration) continue;
      expect(migration.checksum).toMatch(/^[0-9a-f]+$/);

      // 1. Fresh build runs outside a transaction with lifted timeouts and resets.
      const fresh = fakeMigrationClient();
      await applyMigrations(fresh.client, [migration]);
      assertConcurrentIndexBuildLifecycle({
        queries: fresh.queries,
        statements,
        migration,
        applied: fresh.applied,
      });

      if (createStatements.length === 0) continue;

      // 2. Already-valid indexes are skipped without dropping or rebuilding.
      const valid = fakeMigrationClient({ valid: true });
      await applyMigrations(valid.client, [migration]);
      assertValidIndexesSkipped(valid.queries, createStatements, createQualifieds);

      // 3. INVALID indexes left by an interrupted build are pruned before rebuild.
      const invalid = fakeMigrationClient({ valid: false });
      await applyMigrations(invalid.client, [migration]);
      for (let i = 0; i < createStatements.length; i++) {
        assertIndexPrunedBeforeRebuild(
          invalid.queries,
          createQualifieds[i] ?? '',
          createStatements[i] ?? ''
        );
      }

      // 4. Multi-index retries handle mixed validity (valid -> INVALID -> absent)
      //    without stopping early after skipping the first valid index.
      if (createStatements.length > 1) {
        const firstQualified = createQualifieds[0] ?? '';
        const secondQualified = createQualifieds[1] ?? '';
        const mixed = fakeMigrationClient({
          valid: { [firstQualified]: true, [secondQualified]: false },
        });
        await applyMigrations(mixed.client, [migration]);
        expect(mixed.queries.some(q => q.text.trim() === createStatements[0])).toBe(false);
        assertIndexPrunedBeforeRebuild(mixed.queries, secondQualified, createStatements[1] ?? '');
        for (let i = 2; i < createStatements.length; i++) {
          expect(mixed.queries.some(q => q.text.trim() === createStatements[i])).toBe(true);
        }
      }

      // 5. An interrupted build resets session state and records nothing.
      const failed = fakeMigrationClient({ failOnCreate: true });
      await expect(applyMigrations(failed.client, [migration])).rejects.toThrow(
        'interrupted index build'
      );
      assertIndexBuildFailureCleanup({
        queries: failed.queries,
        statements: createStatements,
        applied: failed.applied,
      });
    }

    expect(checked).toBeGreaterThanOrEqual(30);
  });
});
