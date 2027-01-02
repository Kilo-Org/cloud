import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import type { SQL } from 'drizzle-orm';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import migrations from './drizzle/migrations.js';
import {
  cloudAgentChildSessions,
  cloudWakeups,
  controlPlaneMessages,
  costBackfillState,
  eventMutationCursor,
  events,
  historyImport,
  sessionCostTotals,
} from './sqlite-schema.js';

const indexSchema = z
  .object({
    name: z.string(),
    columns: z.array(z.unknown()),
    isUnique: z.boolean(),
    where: z.string().optional(),
  })
  .passthrough();
const tableSchema = z
  .object({
    name: z.string(),
    columns: z.record(z.string(), z.unknown()),
    indexes: z.record(z.string(), indexSchema),
  })
  .passthrough();
const snapshotSchema = z.object({
  id: z.string(),
  prevId: z.string(),
  tables: z.record(z.string(), tableSchema),
});
const snapshots = [
  '0001',
  '0002',
  '0003',
  '0004',
  '0005',
  '0006',
  '0007',
  '0008',
  '0009',
  '0010',
  '0011',
  '0012',
  '0013',
  '0014',
  '0015',
  '0016',
  '0017',
].map(version =>
  snapshotSchema.parse(
    JSON.parse(
      readFileSync(new URL(`./drizzle/meta/${version}_snapshot.json`, import.meta.url), 'utf8')
    )
  )
);

const sqliteDialect = new SQLiteSyncDialect();
const renderIndexColumn = (column: unknown): string => {
  const name = (column as { name?: unknown }).name;
  return typeof name === 'string' ? name : sqliteDialect.sqlToQuery(column as SQL).sql;
};
const unqualifyEvents = (value: string) => value.replaceAll('"events".', '');

describe('restored history migration bundle', () => {
  it('preserves the existing coordinator schema and the complete snapshot ancestry', () => {
    const baseline = snapshots[0];
    for (let index = 1; index < snapshots.length; index += 1)
      expect(snapshots[index].prevId).toBe(snapshots[index - 1].id);
    expect(snapshots[9]?.prevId).toBe('ccca5a73-b369-4993-8b81-c47d308fa91b');
    // Only the history migrations (0003–0005) must preserve the original message schema.
    for (const snapshot of snapshots.slice(2, 5)) {
      expect(snapshot.tables.control_plane_messages).toEqual(
        baseline.tables.control_plane_messages
      );
      expect(snapshot.tables.events.columns).toEqual({
        ...baseline.tables.events.columns,
        mutation_cursor: {
          name: 'mutation_cursor',
          type: 'integer',
          primaryKey: false,
          notNull: true,
          autoincrement: false,
          default: 0,
        },
      });
      expect(snapshot.tables.events.indexes).toEqual({
        ...baseline.tables.events.indexes,
        idx_events_mutation_cursor: {
          name: 'idx_events_mutation_cursor',
          columns: ['mutation_cursor'],
          isUnique: false,
        },
      });
    }
  });

  it('matches the final Drizzle table and column identities', () => {
    const final = snapshots.at(-1);
    if (final === undefined) throw new Error('Missing final snapshot');
    const tables = [
      cloudAgentChildSessions,
      cloudWakeups,
      events,
      eventMutationCursor,
      historyImport,
      controlPlaneMessages,
      sessionCostTotals,
      costBackfillState,
    ].map(getTableConfig);
    expect(Object.keys(final.tables).sort()).toEqual(tables.map(table => table.name).sort());
    for (const table of tables)
      expect(Object.keys(final.tables[table.name].columns).sort()).toEqual(
        table.columns.map(column => column.name).sort()
      );
  });

  it('bundles every journal entry and backfills the replay watermark without rewriting event identities', () => {
    expect(migrations.journal.entries.map(entry => entry.tag)).toEqual([
      '0000_open_union_jack',
      '0001_medical_thunderbolt',
      '0002_aspiring_scourge',
      '0003_session_mutation_cursor',
      '0004_history_hydration_stage',
      '0005_native_history_scope',
      '0006_confused_shiva',
      '0007_session_cost_totals',
      '0008_message_settlement',
      '0009_cloud_wakeups',
      '0010_events_kilocode_removals_index',
      '0011_events_kilo2_messages_index',
      '0012_events_prunable_mutation_cursor_index',
      '0013_events_messages_session_id_index',
      '0014_events_v1_messages_index',
      '0015_events_messages_parent_id_index',
      '0016_events_v1_messages_parent_id_index',
      '0017_events_preparation_attempt_mutation_cursor_index',
    ]);
    expect(Object.keys(migrations.migrations)).toEqual([
      'm0000',
      'm0001',
      'm0002',
      'm0003',
      'm0004',
      'm0005',
      'm0006',
      'm0007',
      'm0008',
      'm0009',
      'm0010',
      'm0011',
      'm0012',
      'm0013',
      'm0014',
      'm0015',
      'm0016',
      'm0017',
    ]);
    expect(migrations.migrations.m0003).toContain('UPDATE `events` SET `mutation_cursor` = `id`');
    expect(migrations.migrations.m0003).toContain('coalesce(max(`mutation_cursor`), 0)');
    expect(migrations.migrations.m0003).not.toMatch(/SET\s+`id`/);
  });

  it('orders journal timestamps so instances already past an entry still apply later ones', () => {
    // The Durable Object migrator applies only entries newer than the last applied `when`,
    // and drizzle-kit stamps new entries with Date.now(), so future-dated entries could be skipped.
    const timestamps = migrations.journal.entries.map(entry => entry.when);
    for (let index = 1; index < timestamps.length; index += 1)
      expect(timestamps[index]).toBeGreaterThan(timestamps[index - 1]);
    expect(timestamps.at(-1)).toBeLessThanOrEqual(Date.now());
  });

  it('indexes scoped chronological hydration batches in the schema, snapshot and migration', () => {
    const name = 'idx_history_import_scope_timestamp_entity';
    const columns = ['kilo_session_id', 'timestamp', 'entity_id'];
    const table = getTableConfig(historyImport);
    expect(table.indexes.map(index => index.config.name)).toEqual([name]);
    expect(table.indexes[0].config.columns).toEqual([
      historyImport.kilo_session_id,
      historyImport.timestamp,
      historyImport.entity_id,
    ]);
    expect(snapshots.at(-1)?.tables.history_import.indexes).toEqual({
      [name]: { name, columns, isUnique: false },
    });
    expect(migrations.migrations.m0005).toContain(
      `CREATE INDEX \`${name}\` ON \`history_import\` (\`kilo_session_id\`,\`timestamp\`,\`entity_id\`)`
    );
  });

  it('indexes kilocode message and part removals through one partial index', () => {
    const name = 'idx_events_kilocode_removals';
    const expectedColumns = [
      'session_id',
      `json_extract("payload", '$.event')`,
      `json_extract("payload", '$.properties.messageID')`,
    ];
    const expectedWhere = `"stream_event_type" = 'kilocode' AND json_valid("payload") AND (json_extract("payload", '$.event') = 'message.removed' OR json_extract("payload", '$.event') = 'message.part.removed')`;
    const expectedSnapshotWhere = `"events"."stream_event_type" = 'kilocode' AND json_valid("events"."payload") AND (json_extract("events"."payload", '$.event') = 'message.removed' OR json_extract("events"."payload", '$.event') = 'message.part.removed')`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    // Runtime SQLite IndexConfig uses `unique`; drizzle-kit snapshots use `isUnique`.
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(expectedWhere);

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedSnapshotWhere,
    });
    expect(migrations.migrations.m0010.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`session_id\`,json_extract(\`payload\`, '$.event'),json_extract(\`payload\`, '$.properties.messageID')) WHERE ${expectedSnapshotWhere};`
    );
  });

  it('indexes v2 conversation message pages through one partial covering index', () => {
    const name = 'idx_events_kilo2_messages';
    const expectedColumns = [
      'session_id',
      `json_extract("payload", '$.properties.sessionID')`,
      `json_extract("payload", '$.properties.message.time.created')`,
      `json_extract("payload", '$.properties.message.id')`,
      'id',
      'mutation_cursor',
      `octet_length("payload")`,
    ];
    const expectedWhere = `"events"."stream_event_type" = 'kilocode' AND "events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0' AND json_valid("events"."payload") AND json_extract("events"."payload", '$.event') = 'conversation.message.updated'`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    const malformedName = 'idx_events_malformed_messages';
    const malformedWhere = `"events"."stream_event_type" = 'kilocode' AND "events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0' AND json_valid("events"."payload") = 0`;
    expect(final?.tables.events.indexes[malformedName]).toEqual({
      name: malformedName,
      columns: ['session_id'],
      isUnique: false,
      where: malformedWhere,
    });
    expect(migrations.migrations.m0011.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`session_id\`,json_extract(\`payload\`, '$.properties.sessionID'),json_extract(\`payload\`, '$.properties.message.time.created'),json_extract(\`payload\`, '$.properties.message.id'),\`id\`,\`mutation_cursor\`,octet_length(\`payload\`)) WHERE ${expectedWhere};
--> statement-breakpoint
CREATE INDEX \`${malformedName}\` ON \`events\` (\`session_id\`) WHERE ${malformedWhere};`
    );
  });

  it('indexes prunable retention rows through one partial covering index', () => {
    const name = 'idx_events_prunable_mutation_cursor';
    const expectedColumns = ['mutation_cursor', 'entity_id'];
    const expectedWhere = `"events"."entity_id" IS NULL OR ("events"."entity_id" >= 'worktree-changes/' AND "events"."entity_id" < 'worktree-changes0') OR ("events"."entity_id" >= 'workspace-artifacts/' AND "events"."entity_id" < 'workspace-artifacts0')`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    expect(migrations.migrations.m0012.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`mutation_cursor\`,\`entity_id\`) WHERE ${expectedWhere};`
    );

    const sqlite = new DatabaseSync(':memory:');
    try {
      const apply = (statement: string) => {
        for (const part of statement.split('--> statement-breakpoint')) {
          if (part.trim()) sqlite.exec(part);
        }
      };
      for (const migration of [
        'm0000',
        'm0001',
        'm0002',
        'm0003',
        'm0004',
        'm0005',
        'm0006',
        'm0007',
        'm0008',
        'm0009',
        'm0010',
        'm0011',
        'm0012',
      ] as const) {
        apply(migrations.migrations[migration]);
      }
      expect(
        sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name)
      ).toBeDefined();
      const plan = sqlite
        .prepare(
          `EXPLAIN QUERY PLAN SELECT count(*) FROM events INDEXED BY ${name} WHERE ${expectedWhere}`
        )
        .all()
        .map(row => String((row as { detail: unknown }).detail));
      expect(plan.some(detail => detail.includes(`COVERING INDEX ${name}`))).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it('indexes message/ event rows by session and id through one partial index', () => {
    const name = 'idx_events_messages_session_id';
    const expectedColumns = ['session_id', 'id'];
    const expectedWhere = `"events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0'`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    expect(migrations.migrations.m0013.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`session_id\`,\`id\`) WHERE ${expectedWhere};`
    );
  });

  it('indexes v1 message pages through one partial covering index', () => {
    const name = 'idx_events_v1_messages';
    const expectedColumns = [
      'session_id',
      `json_extract("payload", '$.properties.info.sessionID')`,
      `case when json_type("payload", '$.properties.info.time.created') in ('integer', 'real') then json_extract("payload", '$.properties.info.time.created') else 0 end`,
      `case when json_type("payload", '$.properties.info.id') = 'text' and length(cast(json_extract("payload", '$.properties.info.id') as blob)) between 1 and 256 then json_extract("payload", '$.properties.info.id') else '' end`,
      'id',
      'mutation_cursor',
      `length(cast(json_extract("payload", '$.properties.info') as blob))`,
    ];
    const expectedWhere = `"events"."stream_event_type" = 'kilocode' AND "events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0' AND json_valid("events"."payload") AND json_extract("events"."payload", '$.event') = 'message.updated'`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    expect(migrations.migrations.m0014.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`session_id\`,json_extract(\`payload\`, '$.properties.info.sessionID'),case when json_type(\`payload\`, '$.properties.info.time.created') in ('integer', 'real') then json_extract(\`payload\`, '$.properties.info.time.created') else 0 end,case when json_type(\`payload\`, '$.properties.info.id') = 'text' and length(cast(json_extract(\`payload\`, '$.properties.info.id') as blob)) between 1 and 256 then json_extract(\`payload\`, '$.properties.info.id') else '' end,\`id\`,\`mutation_cursor\`,length(cast(json_extract(\`payload\`, '$.properties.info') as blob))) WHERE ${expectedWhere};`
    );
  });

  it('indexes fallback turn-start message lookups by parentID through one partial covering index', () => {
    const name = 'idx_events_messages_parent_id';
    const expectedColumns = [
      'session_id',
      `json_extract("payload", '$.properties.sessionID')`,
      `json_extract("payload", '$.properties.parentID')`,
      'id',
      'entity_id',
      `json_valid("payload")`,
    ];
    const expectedWhere = `"events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0' AND json_valid("events"."payload") AND json_extract("events"."payload", '$.properties.parentID') IS NOT NULL`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    expect(migrations.migrations.m0015.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`session_id\`,json_extract(\`payload\`, '$.properties.sessionID'),json_extract(\`payload\`, '$.properties.parentID'),\`id\`,\`entity_id\`,json_valid(\`payload\`)) WHERE ${expectedWhere};`
    );
  });

  it('indexes v1 assistant message lookups by parentID through partial covering indexes', () => {
    const name = 'idx_events_v1_messages_parent_id';
    const legacyName = 'idx_events_v1_messages_legacy_parent_id';
    const expectedColumns = [
      'session_id',
      `json_extract("payload", '$.properties.info.sessionID')`,
      `json_extract("payload", '$.properties.info.parentID')`,
      'id',
      'entity_id',
    ];
    const expectedWhere = `"events"."stream_event_type" = 'kilocode' AND "events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0' AND json_valid("events"."payload") AND json_extract("events"."payload", '$.event') = 'message.updated' AND json_extract("events"."payload", '$.properties.info.role') = 'assistant' AND json_extract("events"."payload", '$.properties.info.parentID') IS NOT NULL`;
    const expectedLegacyColumns = [
      'session_id',
      `json_extract("payload", '$.properties.sessionID')`,
      `json_extract("payload", '$.properties.info.parentID')`,
      'id',
      'entity_id',
    ];
    const expectedLegacyWhere = `${expectedWhere} AND json_type("events"."payload", '$.properties.info.sessionID') IS NOT 'text'`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );
    const legacyIndex = table.indexes.find(candidate => candidate.config.name === legacyName);
    expect(legacyIndex).toBeDefined();
    if (legacyIndex === undefined) throw new Error(`Missing ${legacyName} index`);
    expect(legacyIndex.config.unique).toBe(false);
    expect(
      legacyIndex.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))
    ).toEqual(expectedLegacyColumns);
    const legacyWhere = legacyIndex.config.where;
    expect(legacyWhere).toBeDefined();
    if (legacyWhere === undefined) throw new Error(`Missing ${legacyName} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(legacyWhere).sql)).toBe(
      unqualifyEvents(expectedLegacyWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    expect(final?.tables.events.indexes[legacyName]).toEqual({
      name: legacyName,
      columns: expectedLegacyColumns,
      isUnique: false,
      where: expectedLegacyWhere,
    });
    expect(migrations.migrations.m0016.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`session_id\`,json_extract(\`payload\`, '$.properties.info.sessionID'),json_extract(\`payload\`, '$.properties.info.parentID'),\`id\`,\`entity_id\`) WHERE ${expectedWhere};
--> statement-breakpoint
CREATE INDEX \`${legacyName}\` ON \`events\` (\`session_id\`,json_extract(\`payload\`, '$.properties.sessionID'),json_extract(\`payload\`, '$.properties.info.parentID'),\`id\`,\`entity_id\`) WHERE ${expectedLegacyWhere};`
    );
  });

  it('builds and maintains the v1 parentID indexes for malformed payloads', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const apply = (statement: string) => {
        for (const part of statement.split('--> statement-breakpoint')) {
          if (part.trim()) sqlite.exec(part);
        }
      };
      for (const migration of [
        'm0000',
        'm0001',
        'm0002',
        'm0003',
        'm0004',
        'm0005',
        'm0006',
        'm0007',
        'm0008',
        'm0009',
        'm0010',
        'm0011',
        'm0012',
        'm0013',
        'm0014',
        'm0015',
      ] as const) {
        apply(migrations.migrations[migration]);
      }
      const insert = sqlite.prepare(
        `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id)
         VALUES ('', ?, 'kilocode', ?, ?, ?)`
      );
      const updatePayload = sqlite.prepare('UPDATE events SET payload = ? WHERE entity_id = ?');
      insert.run('workspace_child', '{', 1, 'message/malformed');
      insert.run('workspace_child', '[', 2, 'message/malformed_array');
      insert.run(
        'workspace_child',
        '{"event":"message.updated","properties":{"info":{"id":"msg_v1_assistant","role":"assistant","sessionID":"ses_child","parentID":"msg_prompt","time":{"created":3}}}}',
        3,
        'message/msg_v1_assistant'
      );
      insert.run(
        'workspace_child',
        '{"event":"message.updated","properties":{"sessionID":"ses_child","info":{"id":"msg_v1_legacy","role":"assistant","parentID":"msg_prompt","time":{"created":4}}}}',
        4,
        'message/msg_v1_legacy'
      );
      expect(() => apply(migrations.migrations.m0016)).not.toThrow();
      for (const name of [
        'idx_events_v1_messages_parent_id',
        'idx_events_v1_messages_legacy_parent_id',
      ]) {
        expect(
          sqlite
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`)
            .get(name)
        ).toBeDefined();
      }
      expect(() =>
        insert.run('workspace_child', 'not json', 5, 'message/malformed_insert')
      ).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_v1_assistant')).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_v1_legacy')).not.toThrow();
      expect(() =>
        insert.run('workspace_child', 'null', 6, 'message/malformed_null')
      ).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it('builds and maintains the parentID messages index for malformed payloads', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const apply = (statement: string) => {
        for (const part of statement.split('--> statement-breakpoint')) {
          if (part.trim()) sqlite.exec(part);
        }
      };
      for (const migration of [
        'm0000',
        'm0001',
        'm0002',
        'm0003',
        'm0004',
        'm0005',
        'm0006',
        'm0007',
        'm0008',
        'm0009',
        'm0010',
        'm0011',
        'm0012',
        'm0013',
        'm0014',
      ] as const) {
        apply(migrations.migrations[migration]);
      }
      const insert = sqlite.prepare(
        `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id)
         VALUES ('', ?, 'kilocode', ?, ?, ?)`
      );
      const updatePayload = sqlite.prepare('UPDATE events SET payload = ? WHERE entity_id = ?');
      insert.run('workspace_child', '{', 1, 'message/malformed');
      insert.run('workspace_child', '[', 2, 'message/malformed_array');
      insert.run(
        'workspace_child',
        '{"event":"conversation.message.updated","properties":{"sessionID":"ses_child","message":{"id":"msg_user","time":{"created":3}}}}',
        3,
        'message/msg_user'
      );
      insert.run(
        'workspace_child',
        '{"event":"conversation.message.updated","properties":{"sessionID":"ses_child","parentID":"msg_user","message":{"id":"msg_answer","time":{"created":4}}}}',
        4,
        'message/msg_answer'
      );
      expect(() => apply(migrations.migrations.m0015)).not.toThrow();
      expect(
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_messages_parent_id'`
          )
          .get()
      ).toBeDefined();
      expect(() =>
        insert.run('workspace_child', 'not json', 5, 'message/malformed_insert')
      ).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_answer')).not.toThrow();
      expect(() =>
        insert.run('workspace_child', 'null', 6, 'message/malformed_null')
      ).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it('builds and maintains the v1 messages index for malformed kilocode payloads', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const apply = (statement: string) => {
        for (const part of statement.split('--> statement-breakpoint')) {
          if (part.trim()) sqlite.exec(part);
        }
      };
      for (const migration of [
        'm0000',
        'm0001',
        'm0002',
        'm0003',
        'm0004',
        'm0005',
        'm0006',
        'm0007',
        'm0008',
        'm0009',
        'm0010',
        'm0011',
        'm0012',
        'm0013',
      ] as const) {
        apply(migrations.migrations[migration]);
      }
      const insert = sqlite.prepare(
        `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id)
         VALUES ('', ?, 'kilocode', ?, ?, ?)`
      );
      const updatePayload = sqlite.prepare('UPDATE events SET payload = ? WHERE entity_id = ?');
      insert.run('workspace_child', '{', 1, 'message/malformed');
      insert.run('workspace_child', '[', 2, 'message/malformed_array');
      insert.run(
        'workspace_child',
        '{"event":"message.updated","properties":{"info":{"id":"msg_valid","sessionID":"ses_child","time":{"created":3}}}}',
        3,
        'message/msg_valid'
      );
      expect(() => apply(migrations.migrations.m0014)).not.toThrow();
      expect(
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_v1_messages'`
          )
          .get()
      ).toBeDefined();
      expect(() =>
        insert.run('workspace_child', 'not json', 4, 'message/malformed_insert')
      ).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_valid')).not.toThrow();
      expect(() =>
        insert.run('workspace_child', 'null', 5, 'message/malformed_null')
      ).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it('builds the v2 messages index without parsing malformed kilocode payloads', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const apply = (statement: string) => {
        for (const part of statement.split('--> statement-breakpoint')) {
          if (part.trim()) sqlite.exec(part);
        }
      };
      for (const migration of [
        'm0000',
        'm0001',
        'm0002',
        'm0003',
        'm0004',
        'm0005',
        'm0006',
        'm0007',
        'm0008',
        'm0009',
        'm0010',
      ] as const) {
        apply(migrations.migrations[migration]);
      }
      const insert = sqlite.prepare(
        `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id)
         VALUES ('', ?, 'kilocode', ?, ?, ?)`
      );
      const updatePayload = sqlite.prepare('UPDATE events SET payload = ? WHERE entity_id = ?');
      insert.run('workspace_child', '{', 1, 'message/malformed');
      insert.run('workspace_child', '[', 2, 'message/malformed_array');
      insert.run(
        'workspace_child',
        '{"event":"conversation.message.updated","properties":{"sessionID":"ses_child","message":{"id":"msg_valid","time":{"created":3}}}}',
        3,
        'message/msg_valid'
      );
      expect(() => apply(migrations.migrations.m0011)).not.toThrow();
      expect(
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_kilo2_messages'`
          )
          .get()
      ).toBeDefined();
      expect(() =>
        insert.run('workspace_child', 'not json', 4, 'message/malformed_insert')
      ).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_valid')).not.toThrow();
      expect(() =>
        insert.run('workspace_child', 'null', 5, 'message/malformed_null')
      ).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it('builds and maintains the removals index for malformed kilocode payloads', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const apply = (statement: string) => {
        for (const part of statement.split('--> statement-breakpoint')) {
          if (part.trim()) sqlite.exec(part);
        }
      };
      for (const migration of [
        'm0000',
        'm0001',
        'm0002',
        'm0003',
        'm0004',
        'm0005',
        'm0006',
        'm0007',
        'm0008',
        'm0009',
      ] as const) {
        apply(migrations.migrations[migration]);
      }
      const insert = sqlite.prepare(
        `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id)
         VALUES ('', ?, 'kilocode', ?, ?, ?)`
      );
      const updatePayload = sqlite.prepare('UPDATE events SET payload = ? WHERE entity_id = ?');
      insert.run('workspace_child', '{', 1, 'message/malformed');
      insert.run(
        'workspace_child',
        '{"event":"message.removed","properties":{"sessionID":"ses_child","messageID":"msg_removed"}}',
        2,
        'message/msg_removed'
      );
      insert.run(
        'workspace_child',
        '{"event":"message.part.removed","properties":{"messageID":"msg_valid","partID":"prt_removed"}}',
        3,
        'part/msg_valid/prt_removed'
      );
      insert.run(
        'workspace_child',
        '{"event":"message.updated","properties":{"info":{"id":"msg_valid","role":"assistant"}}}',
        4,
        'message/msg_valid'
      );
      expect(() => apply(migrations.migrations.m0010)).not.toThrow();
      expect(
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_kilocode_removals'`
          )
          .get()
      ).toBeDefined();
      expect(() => insert.run('workspace_child', '[', 5, 'message/malformed_insert')).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_removed')).not.toThrow();
      expect(() => updatePayload.run('{', 'part/msg_valid/prt_removed')).not.toThrow();
      expect(() => updatePayload.run('{', 'message/msg_valid')).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it('indexes preparation attempt summaries by recency through one partial index', () => {
    const name = 'idx_events_preparation_attempt_mutation_cursor';
    const expectedColumns = ['stream_event_type', 'mutation_cursor', 'id'];
    const expectedWhere = `"events"."stream_event_type" = 'preparing' AND "events"."entity_id" >= 'preparation/attempt/' AND "events"."entity_id" < 'preparation/attempt0'`;

    const table = getTableConfig(events);
    const index = table.indexes.find(candidate => candidate.config.name === name);
    expect(index).toBeDefined();
    if (index === undefined) throw new Error(`Missing ${name} index`);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => unqualifyEvents(renderIndexColumn(column)))).toEqual(
      expectedColumns
    );
    const where = index.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error(`Missing ${name} predicate`);
    expect(unqualifyEvents(sqliteDialect.sqlToQuery(where).sql)).toBe(
      unqualifyEvents(expectedWhere)
    );

    const final = snapshots.at(-1);
    expect(final?.tables.events.indexes[name]).toEqual({
      name,
      columns: expectedColumns,
      isUnique: false,
      where: expectedWhere,
    });
    expect(migrations.migrations.m0017.trim()).toBe(
      `CREATE INDEX \`${name}\` ON \`events\` (\`stream_event_type\`,\`mutation_cursor\`,\`id\`) WHERE ${expectedWhere};`
    );
  });

  it('keys the durable cost total by session scope and tracks the backfill watermark', () => {
    expect(migrations.migrations.m0007).toContain('CREATE TABLE `session_cost_totals`');
    expect(migrations.migrations.m0007).toContain('PRIMARY KEY(`session_id`, `kilo_session_id`)');
    expect(migrations.migrations.m0007).toContain('`total_dollars` real NOT NULL');
    expect(migrations.migrations.m0007).toContain('CREATE TABLE `cost_backfill_state`');
    const final = snapshots.at(-1);
    expect(final?.tables.session_cost_totals.columns.total_dollars).toMatchObject({
      type: 'real',
      notNull: true,
    });
    expect(final?.tables.cost_backfill_state.columns.cursor).toMatchObject({
      type: 'integer',
      notNull: true,
      default: 0,
    });
  });
});
