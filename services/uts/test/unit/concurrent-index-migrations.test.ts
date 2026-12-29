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

// Pre-existing mixed or legacy concurrent-index migrations:
// - 0081 predates the no-IF-NOT-EXISTS rule.
// - 0103, 0119, 0167 combine table/constraint swaps with concurrent builds.
const REVIEWED_MIXED_CONCURRENT_MIGRATIONS = new Set([81, 103, 119, 167]);

const CREATE_CONCURRENT_RE =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+ON\s+"([^"]+)"\."([^"]+)"/i;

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
  it('keeps every pure concurrent-index migration valid, retry-safe, and migrator-compatible', async () => {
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
      if (!entry || REVIEWED_MIXED_CONCURRENT_MIGRATIONS.has(entry.idx)) continue;

      const sql = await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
      if (!/\bCONCURRENTLY\b/i.test(sql)) continue;

      checked++;
      expect(entry.breakpoints, `${entry.tag} must enable breakpoints`).toBe(true);
      const previous = journal.entries[index - 1];
      if (previous) {
        expect(entry.when, `${entry.tag} timestamp must follow ${previous.tag}`).toBeGreaterThan(
          previous.when
        );
      }

      const statements = splitCleanStatements(sql);
      expect(statements.length, `${entry.tag} must have statements`).toBeGreaterThan(0);

      const qualifieds: string[] = [];
      for (const statement of statements) {
        const match = CREATE_CONCURRENT_RE.exec(statement);
        expect(match, `${entry.tag}: expected CREATE [UNIQUE] INDEX CONCURRENTLY`).not.toBeNull();
        expect(match?.[1], `${entry.tag}: must not use IF NOT EXISTS`).toBeUndefined();
        const indexName = match?.[2] ?? '';
        const schemaName = match?.[3] ?? '';
        qualifieds.push(`"${schemaName}"."${indexName}"`);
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

      // 2. Already-valid indexes are skipped without dropping or rebuilding.
      const valid = fakeMigrationClient({ valid: true });
      await applyMigrations(valid.client, [migration]);
      assertValidIndexesSkipped(valid.queries, statements, qualifieds);

      // 3. INVALID indexes left by an interrupted build are pruned before rebuild.
      const invalid = fakeMigrationClient({ valid: false });
      await applyMigrations(invalid.client, [migration]);
      for (let i = 0; i < statements.length; i++) {
        assertIndexPrunedBeforeRebuild(invalid.queries, qualifieds[i] ?? '', statements[i] ?? '');
      }

      // 4. An interrupted build resets session state and records nothing.
      const failed = fakeMigrationClient({ failOnCreate: true });
      await expect(applyMigrations(failed.client, [migration])).rejects.toThrow(
        'interrupted index build'
      );
      assertIndexBuildFailureCleanup({
        queries: failed.queries,
        statements,
        applied: failed.applied,
      });
    }

    expect(checked).toBeGreaterThanOrEqual(30);
  });
});
