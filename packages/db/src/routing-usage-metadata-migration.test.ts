import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  microdollar_usage_metadata,
  routing_model,
  routing_variant,
  routing_table_version,
} from './schema';

const fields = {
  fresh_pick_mode: 'smallint',
  routing_mode_setting: 'smallint',
  routing_mode_source: 'smallint',
  routing_mode_override: 'smallint',
  fresh_pick_model: 'integer',
  fresh_pick_variant: 'integer',
  routing_candidates: 'jsonb',
  routing_candidate_count: 'integer',
  task_type: 'smallint',
  subtask_type: 'smallint',
  context_complexity: 'smallint',
  reasoning_complexity: 'smallint',
  risk_level: 'smallint',
  execution_mode: 'smallint',
  routing_outcome: 'smallint',
  classification_source: 'smallint',
  switch_reason: 'smallint',
  model_switched: 'boolean',
  requires_tools: 'boolean',
  picked_model: 'integer',
  picked_variant: 'integer',
  routing_table_version: 'integer',
  parent_session_id: 'text',
} as const;

const lookupColumns: Record<string, string> = {
  picked_model: 'picked_model_id',
  fresh_pick_model: 'fresh_pick_model_id',
  picked_variant: 'picked_variant_id',
  fresh_pick_variant: 'fresh_pick_variant_id',
  routing_table_version: 'routing_table_version_id',
};
const dictionaries = { routing_model, routing_variant, routing_table_version };

function migrationFiles() {
  const journal = JSON.parse(
    readFileSync(join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; tag: string }[] };
  const entry = journal.entries.find(value => value.tag.endsWith('_routing_usage_metadata'));
  if (!entry) throw new Error('Missing routing usage migration');
  const previous = journal.entries.find(value => value.idx === entry.idx - 1);
  if (!previous) throw new Error('Missing preceding migration');
  return {
    sql: join(__dirname, 'migrations', `${entry.tag}.sql`),
    snapshot: join(__dirname, 'migrations/meta', `${entry.tag.split('_')[0]}_snapshot.json`),
    previous: join(__dirname, 'migrations/meta', `${previous.tag.split('_')[0]}_snapshot.json`),
  };
}

describe('routing usage metadata migration', () => {
  it('adds scoped nullable columns and indexed dictionaries without backfill', () => {
    const migration = readFileSync(migrationFiles().sql, 'utf8');
    const statements = migration.split('--> statement-breakpoint').map(value => value.trim());
    expect(
      statements.filter(statement =>
        statement.startsWith('ALTER TABLE "microdollar_usage_metadata"')
      )
    ).toEqual(
      Object.entries(fields).map(
        ([name, type]) =>
          `ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "${lookupColumns[name] ?? name}" ${type};`
      )
    );
    expect(statements).toHaveLength(29); // 3 dictionaries, 23 nullable columns, 3 unique indexes.
    expect(migration).not.toMatch(/DROP |UPDATE |DELETE |NOT NULL DEFAULT/i);
    for (const name of Object.keys(dictionaries)) {
      expect(migration).toContain(`CREATE TABLE "${name}"`);
      expect(migration).toContain(`CREATE UNIQUE INDEX "UQ_${name}"`);
    }
    const columns = getTableConfig(microdollar_usage_metadata).columns;
    expect(columns.map(column => column.name)).not.toContain('sticky');
    const writer = readFileSync(
      join(__dirname, '../../web-shared/src/lib/ai-gateway/processUsage.ts'),
      'utf8'
    );
    expect(writer).not.toContain('metadataFields.sticky');
    for (const name of Object.keys(fields)) {
      if (name === 'routing_candidates')
        expect(writer).toContain('JSON.stringify(routingCandidates)}::jsonb');
      else if (lookupColumns[name]) expect(writer).toContain('routingKeys.' + name);
      else expect(writer).toContain('${metadataFields.' + name + ' ?? null}');
    }
    for (const [name, type] of Object.entries(fields)) {
      const column = columns.find(candidate => candidate.name === (lookupColumns[name] ?? name));
      expect(column?.getSQLType()).toBe(type);
      expect(column?.notNull).toBe(false);
      expect(column?.hasDefault).toBe(false);
    }
  });
  it('records the generated migration snapshot without changing older table definitions', () => {
    const previous = JSON.parse(readFileSync(migrationFiles().previous, 'utf8'));
    const current = JSON.parse(readFileSync(migrationFiles().snapshot, 'utf8'));
    expect(current.prevId).toBe(previous.id);
    const added = current.tables['public.microdollar_usage_metadata'].columns;
    for (const [name, type] of Object.entries(fields)) {
      const column = lookupColumns[name] ?? name;
      expect(added[column]).toEqual({ name: column, type, primaryKey: false, notNull: false });
      delete added[column];
    }
    for (const [name, table] of Object.entries(dictionaries)) {
      expect(current.tables[`public.${name}`]).toBeDefined();
      delete current.tables[`public.${name}`];
      const config = getTableConfig(table);
      expect(config.columns.map(column => column.name)).toEqual([`${name}_id`, name]);
      expect(config.columns[0].primary).toBe(true);
      expect(config.columns[1].notNull).toBe(true);
      expect(
        config.indexes.some(index => index.config.name === `UQ_${name}` && index.config.unique)
      ).toBe(true);
    }
    expect(current.tables).toEqual(previous.tables);
    expect(current.views).toEqual(previous.views);
  });
});

it('documents every storage field and keeps T1 tool and switch mappings separate', () => {
  const docs = readFileSync(join(__dirname, '../../usage-contracts/routing-metadata.md'), 'utf8');
  const rows = docs
    .split('\n')
    .filter(line => line.startsWith('|'))
    .map(line =>
      line
        .split('|')
        .slice(1, -1)
        .map(cell => cell.trim())
    );
  for (const row of rows) expect(row).toHaveLength(3);
  expect(rows.find(row => row[0] === '`classifierResult.classification.requiresTools`')?.[1]).toBe(
    '`requires_tools`'
  );
  expect(rows.find(row => row[0] === '`decision.routing.switched`')?.[1]).toBe('`model_switched`');
  const storageTable = docs
    .split('## Storage and wire values')[1]
    ?.split('## Meaning and expected blanks')[0];
  const storageFields = storageTable
    ?.split('\n')
    .filter(line => line.startsWith('| `'))
    .map(line => line.split('|')[1]?.trim().replaceAll('`', ''));
  expect(storageFields?.sort()).toEqual(Object.keys(fields).sort());
});
