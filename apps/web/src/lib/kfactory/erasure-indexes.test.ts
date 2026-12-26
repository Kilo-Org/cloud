import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import { contentVersions, instructionVersions } from './schema';

const MIGRATION_TAG = '0013_owner_erasure_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const EXPECTED_INDEXES = [
  {
    table: instructionVersions,
    name: 'factory_instruction_versions_owner_idx',
  },
  {
    table: contentVersions,
    name: 'factory_content_versions_owner_idx',
  },
] as const;

describe('KFactory owner erasure indexes', () => {
  it('declares composite owner cursor indexes on content and instruction versions', () => {
    for (const { table, name } of EXPECTED_INDEXES) {
      const index = getTableConfig(table).indexes.find(index => index.config.name === name);
      expect(index?.config.columns.map(column => (column as { name?: string }).name)).toEqual([
        'owner_id',
        'created_at',
        'id',
      ]);
    }
  });

  it('ships the owner indexes in a journaled migration after the erasure function', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: Array<{ idx: number; tag: string }> };
    const erasure = journal.entries.find(entry => entry.tag === '0012_owner_erasure_function');
    const indexes = journal.entries.find(entry => entry.tag === MIGRATION_TAG);
    expect(erasure).toBeDefined();
    expect(indexes?.idx).toBeGreaterThan(erasure?.idx ?? -1);

    const sql = fs.readFileSync(path.join(migrationsDir, MIGRATION_FILE), 'utf-8');
    expect(sql).toContain(
      'CREATE INDEX "factory_instruction_versions_owner_idx" ON "factory"."instruction_versions" USING btree ("owner_id","created_at","id")'
    );
    expect(sql).toContain(
      'CREATE INDEX "factory_content_versions_owner_idx" ON "factory"."content_versions" USING btree ("owner_id","created_at","id")'
    );
  });
});
