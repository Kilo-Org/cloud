import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SQL, is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import { auditEvents } from '../../src/db/schema';

const INDEX = 'audit_events_account_created_idx';
const PARENT_QUALIFIED = `"uts"."${INDEX}"`;
const PARENT_TABLE = '"uts"."audit_events"';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."audit_events" USING btree ("account_id", "created_at") WHERE (account_id IS NOT NULL);`;

type RecordedQuery = { text: string; values?: unknown[]; queryMode?: string };
type Partition = {
  oid: string;
  schema: string;
  name: string;
  relkind?: 'r' | 'p';
  parent?: string;
};

const CREATE_INDEX_SQL =
  /^CREATE (UNIQUE )?INDEX (CONCURRENTLY )?("[^"]+") ON (ONLY )?("[^"]+"\."[^"]+")([\s\S]*)$/;
const QUALIFIED_IDENT = /^"[^"]+"\."[^"]+"$/;
const QUALIFIED_PARTS = /^"([^"]+)"\."([^"]+)"$/;

function unquoteIdent(identifier: string): string {
  return identifier.slice(1, -1).replaceAll('""', '"');
}

function qualifiedIndex(tableQualified: string, indexIdent: string): string {
  const match = QUALIFIED_PARTS.exec(tableQualified);
  if (!match) throw new Error(`invalid qualified table name: ${tableQualified}`);
  return `"${match[1]}"."${unquoteIdent(indexIdent)}"`;
}

function fakeClient(
  options: {
    partitioned?: boolean;
    valid?: Record<string, boolean>;
    partitions?: Partition[];
    attached?: string[];
    failOn?: (text: string) => boolean;
  } = {}
) {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = new Map(Object.entries(options.valid ?? {}));
  const partitions = options.partitions ?? [];
  const attachedByIndex = new Map<string, Set<string>>([
    [PARENT_QUALIFIED, new Set(options.attached ?? [])],
  ]);
  const indexTable = new Map<string, string>([[PARENT_QUALIFIED, PARENT_TABLE]]);
  const childOwners = new Map<string, Partition>();
  const partitionByOid = new Map(partitions.map(partition => [partition.oid, partition]));
  const directChildren = (tableQualified: string) =>
    partitions.filter(partition => (partition.parent ?? PARENT_TABLE) === tableQualified);
  const query = async (
    config: string | { text: string; values?: unknown[]; queryMode?: string },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    queries.push({ text, values: params, queryMode });
    if (options.failOn?.(text)) throw new Error('interrupted partitioned build');
    if (text === 'SHOW lock_timeout') return { rows: [{ lock_timeout: '0' }] };
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    if (text.includes('SELECT c.relkind')) {
      return { rows: options.partitioned ? [{ relkind: 'p' }] : [] };
    }
    if (text.includes('AS has_children')) {
      const tableQualified = params?.[0] as string;
      return { rows: [{ has_children: directChildren(tableQualified).length > 0 }] };
    }
    if (text.includes('FROM pg_catalog.pg_inherits ti')) {
      if (!text.includes('NOT EXISTS'))
        throw new Error('partition lookup must anti-join attachments');
      const tableQualified = params?.[0] as string;
      const parentIndex = params?.[1] as string;
      const attached = attachedByIndex.get(parentIndex) ?? new Set<string>();
      return {
        rows: directChildren(tableQualified)
          .filter(partition => !attached.has(partition.oid))
          .map(partition => ({
            oid: partition.oid,
            schema: partition.schema,
            name: partition.name,
            relkind: partition.relkind ?? 'r',
          })),
      };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const key = params?.[0] as string;
      const value = valid.get(key);
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS ')) {
      const target = text.slice('DROP INDEX CONCURRENTLY IF EXISTS '.length);
      if (!QUALIFIED_IDENT.test(target)) {
        throw new Error(`invalid DROP INDEX CONCURRENTLY target: ${text}`);
      }
      const ownerTable = indexTable.get(target);
      const ownerPartition = partitions.find(
        partition => `"${partition.schema}"."${partition.name}"` === ownerTable
      );
      const targetPartitioned =
        ownerTable === PARENT_TABLE
          ? options.partitioned === true
          : ownerPartition?.relkind === 'p';
      if (targetPartitioned) {
        throw new Error(`cannot drop partitioned index concurrently: ${text}`);
      }
      valid.delete(target);
      return { rows: [] };
    }
    if (text.startsWith('DROP INDEX IF EXISTS ')) {
      const target = text.slice('DROP INDEX IF EXISTS '.length);
      if (!QUALIFIED_IDENT.test(target)) {
        throw new Error(`invalid DROP INDEX target: ${text}`);
      }
      valid.delete(target);
      return { rows: [] };
    }
    if (text.startsWith('CREATE ') && /\bINDEX\b/.test(text)) {
      if (!text.startsWith('CREATE INDEX') && !text.startsWith('CREATE UNIQUE INDEX')) {
        throw new Error(`invalid CREATE INDEX SQL: ${text}`);
      }
      const match = CREATE_INDEX_SQL.exec(text);
      if (!match) throw new Error(`invalid CREATE INDEX SQL: ${text}`);
      const concurrent = match[2] !== undefined;
      const only = match[4] !== undefined;
      const tableQualified = match[5]!;
      const qualified = qualifiedIndex(tableQualified, match[3]!);
      const owner = partitions.find(
        partition => `"${partition.schema}"."${partition.name}"` === tableQualified
      );
      const targetPartitioned =
        tableQualified === PARENT_TABLE ? options.partitioned === true : owner?.relkind === 'p';
      if (concurrent && targetPartitioned) {
        throw new Error(`cannot create index on partitioned table concurrently: ${text}`);
      }
      if (only) {
        if (!targetPartitioned) {
          throw new Error(`CREATE INDEX ON ONLY used on a non-partitioned target: ${text}`);
        }
        valid.set(qualified, false);
        indexTable.set(qualified, tableQualified);
        if (owner) childOwners.set(qualified, owner);
        return { rows: [] };
      }
      if (targetPartitioned && directChildren(tableQualified).length > 0) {
        throw new Error(
          `cannot create blocking index directly on non-empty partitioned table: ${text}`
        );
      }
      valid.set(qualified, true);
      indexTable.set(qualified, tableQualified);
      if (owner) childOwners.set(qualified, owner);
      return { rows: [] };
    }
    if (text.startsWith('ALTER INDEX ')) {
      const attach = /^ALTER INDEX ("[^"]+"\."[^"]+") ATTACH PARTITION ("[^"]+"\."[^"]+")$/.exec(
        text
      );
      if (!attach) throw new Error(`invalid ALTER INDEX ATTACH PARTITION SQL: ${text}`);
      const parentIndex = attach[1]!;
      const childIndex = attach[2]!;
      const parentName = /^"[^"]+"\."([^"]+)"$/.exec(parentIndex)?.[1];
      let owner = childOwners.get(childIndex);
      if (!owner && parentName !== undefined) {
        const unquotedParentName = parentName.replaceAll('""', '"');
        owner = partitions.find(
          partition =>
            `"${partition.schema}"."${partitionChildName(unquotedParentName, partition.oid, partition.name)}"` ===
            childIndex
        );
      }
      if (!owner) throw new Error(`ATTACH PARTITION target is not a known partition: ${text}`);
      let parentSet = attachedByIndex.get(parentIndex);
      if (!parentSet) {
        parentSet = new Set();
        attachedByIndex.set(parentIndex, parentSet);
      }
      parentSet.add(owner.oid);
      const parentTable = indexTable.get(parentIndex);
      if (parentTable && parentSet.size === directChildren(parentTable).length) {
        valid.set(parentIndex, true);
      }
      return { rows: [] };
    }
    return { rows: [] };
  };
  return {
    client: { query } as unknown as pg.Client,
    queries,
    applied,
    valid,
    attachedByIndex,
    partitionByOid,
  };
}

async function migration0127(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0127_audit_events_account_created_idx.sql')
  );
  if (!migration) throw new Error('0127 migration is missing from the Drizzle manifest');
  return migration;
}

describe('audit_events (account_id, created_at) partial index', () => {
  it('declares the partial non-unique btree index on the partitioned Drizzle table', () => {
    const config = getTableConfig(auditEvents).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))
    ).toEqual(['account_id', 'created_at']);
    const dialect = new PgDialect();
    expect(is(config!.where, SQL)).toBe(true);
    expect(dialect.sqlToQuery(config!.where as SQL).sql).toBe('(account_id IS NOT NULL)');
  });

  it('ships a concurrent-index-only migration registered as idx 127', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 127);
    expect(entry).toMatchObject({
      idx: 127,
      version: '7',
      tag: '0127_audit_events_account_created_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 126);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.trim()).toBe(STATEMENT);
    expect(sql).not.toMatch(/IF NOT EXISTS/i);
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      STATEMENT,
    ]);
    const migration = await migration0127();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds a partitioned index via ON ONLY, concurrent child builds, and attaches', async () => {
    const partitions = [
      { oid: '101', schema: 'uts', name: 'audit_events_2026_12_18' },
      { oid: '102', schema: 'uts', name: 'audit_events_2026_12_19' },
    ];
    const migration = await migration0127();
    const { client, queries, applied } = fakeClient({ partitioned: true, partitions });

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const parentCreate = queries.findIndex(query =>
      query.text.startsWith(
        `CREATE INDEX "${INDEX}" ON ONLY ${PARENT_TABLE} USING btree ("account_id", "created_at")`
      )
    );
    expect(
      queries.some(query =>
        query.text.startsWith(`CREATE INDEX CONCURRENTLY "${INDEX}" ON ONLY ${PARENT_TABLE}`)
      )
    ).toBe(false);
    const partitionLookups = queries.filter(query =>
      query.text.includes('FROM pg_catalog.pg_inherits ti')
    );
    expect(partitionLookups).toHaveLength(1);
    expect(partitionLookups[0]?.text).toContain('NOT EXISTS');
    const childCreates = queries
      .map((query, index) =>
        query.text.startsWith(`CREATE INDEX CONCURRENTLY "${INDEX}_`) &&
        !query.text.includes(' ON ONLY ')
          ? index
          : -1
      )
      .filter(index => index !== -1);
    const attaches = queries
      .map((query, index) =>
        query.text.startsWith(`ALTER INDEX ${PARENT_QUALIFIED} ATTACH PARTITION `) ? index : -1
      )
      .filter(index => index !== -1);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(parentCreate).toBeGreaterThan(-1);
    expect(childCreates).toHaveLength(2);
    expect(attaches).toHaveLength(2);
    expect(childCreates[0]).toBeGreaterThan(parentCreate);
    expect(attaches[0]).toBeGreaterThan(childCreates[0]!);
    expect(attaches[1]).toBeGreaterThan(attaches[0]);
    expect(queries.some(query => query.text.trim() === STATEMENT)).toBe(false);
    for (const query of queries) {
      expect(query.text).not.toMatch(
        /^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?"(?:[^"]|"")+"\."(?:[^"]|"")+"/
      );
    }
    for (let index = 0; index < 2; index += 1) {
      expect(queries[childCreates[index]!]?.text).toContain(
        ` ON "uts"."audit_events_2026_12_1${8 + index}" USING btree ("account_id", "created_at") WHERE (account_id IS NOT NULL);`
      );
      expect(queries[childCreates[index]!]?.text).toContain('CREATE INDEX CONCURRENTLY "');
      expect(queries[childCreates[index]!]?.text).not.toMatch(/ ON ONLY /);
    }
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(attaches[1]!);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('recurses per sub-partitioned table before attaching child partitioned indexes', async () => {
    const subTable = '"uts"."audit_events_sub"';
    const partitions: Partition[] = [
      { oid: '401', schema: 'uts', name: 'audit_events_sub', relkind: 'p', parent: PARENT_TABLE },
      {
        oid: '402',
        schema: 'uts',
        name: 'audit_events_sub_a',
        relkind: 'r',
        parent: subTable,
      },
    ];
    const subIndex = partitionChildName(INDEX, '401', 'audit_events_sub');
    const leafIndex = partitionChildName(subIndex, '402', 'audit_events_sub_a');
    const migration = await migration0127();
    const { client, queries, applied } = fakeClient({ partitioned: true, partitions });

    await applyMigrations(client, [migration]);

    const parentCreate = queries.findIndex(query =>
      query.text.startsWith(`CREATE INDEX "${INDEX}" ON ONLY ${PARENT_TABLE}`)
    );
    const subCreate = queries.findIndex(query =>
      query.text.startsWith(`CREATE INDEX "${subIndex}" ON ONLY ${subTable}`)
    );
    const leafCreate = queries.findIndex(query =>
      query.text.startsWith(
        `CREATE INDEX CONCURRENTLY "${leafIndex}" ON "uts"."audit_events_sub_a"`
      )
    );
    const leafAttach = queries.findIndex(
      query =>
        query.text === `ALTER INDEX "uts"."${subIndex}" ATTACH PARTITION "uts"."${leafIndex}"`
    );
    const subAttach = queries.findIndex(
      query => query.text === `ALTER INDEX ${PARENT_QUALIFIED} ATTACH PARTITION "uts"."${subIndex}"`
    );
    expect(parentCreate).toBeGreaterThan(-1);
    expect(subCreate).toBeGreaterThan(parentCreate);
    expect(leafCreate).toBeGreaterThan(subCreate);
    expect(leafAttach).toBeGreaterThan(leafCreate);
    expect(subAttach).toBeGreaterThan(leafAttach);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips a valid parent index, preserves an INVALID one, and rebuilds only unattached invalid children', async () => {
    const migration = await migration0127();
    const partitions = [
      { oid: '201', schema: 'uts', name: 'audit_events_a' },
      { oid: '202', schema: 'uts', name: 'audit_events_b' },
      { oid: '203', schema: 'uts', name: 'audit_events_c' },
    ];

    const validRun = fakeClient({
      partitioned: true,
      partitions,
      valid: { [PARENT_QUALIFIED]: true },
    });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => /^CREATE (?:UNIQUE )?INDEX /.test(query.text))).toBe(
      false
    );
    expect(validRun.queries.some(query => query.text.startsWith('ALTER INDEX'))).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeClient({
      partitioned: true,
      partitions,
      attached: ['201'],
      valid: { [PARENT_QUALIFIED]: false },
    });
    await applyMigrations(invalidRun.client, [migration]);

    expect(
      invalidRun.queries.some(
        query =>
          query.text.startsWith(`DROP INDEX CONCURRENTLY IF EXISTS ${PARENT_QUALIFIED}`) ||
          query.text.startsWith(`CREATE INDEX "${INDEX}" ON ONLY`) ||
          query.text.startsWith(`CREATE INDEX CONCURRENTLY ${PARENT_QUALIFIED} ON ONLY`)
      )
    ).toBe(false);
    const childCreates = invalidRun.queries.filter(
      query =>
        query.text.startsWith(`CREATE INDEX CONCURRENTLY "${INDEX}_`) &&
        !query.text.includes(' ON ONLY ')
    );
    expect(childCreates).toHaveLength(2);
    expect(childCreates.some(query => query.text.includes('"audit_events_a"'))).toBe(false);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('drops an INVALID unattached child, reuses a valid one, and keeps child names within 63 bytes', async () => {
    const longName = `audit_events_${'x'.repeat(60)}`;
    const partitions = [
      { oid: '301', schema: 'uts', name: longName },
      { oid: '302', schema: 'uts', name: 'audit_events_valid_child' },
    ];
    const longChild = `"uts"."${partitionChildName(INDEX, '301', longName)}"`;
    const validChild = `"uts"."${partitionChildName(INDEX, '302', 'audit_events_valid_child')}"`;
    const migration = await migration0127();
    const { client, queries, applied } = fakeClient({
      partitioned: true,
      partitions,
      valid: {
        [PARENT_QUALIFIED]: false,
        [validChild]: true,
        [longChild]: false,
      },
    });

    await applyMigrations(client, [migration]);

    expect(
      queries.some(query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${longChild}`)
    ).toBe(true);
    expect(
      queries.some(query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${validChild}`)
    ).toBe(false);
    const creates = queries
      .filter(query => query.text.startsWith(`CREATE INDEX CONCURRENTLY "${INDEX}_`))
      .map(query => /^CREATE INDEX CONCURRENTLY "([^"]+)"/.exec(query.text)?.[1])
      .filter((name): name is string => name !== undefined);
    expect(creates).toHaveLength(1);
    expect(Buffer.byteLength(creates[0]!, 'utf8')).toBeLessThanOrEqual(63);
    expect(
      queries.some(query =>
        query.text.startsWith(`ALTER INDEX ${PARENT_QUALIFIED} ATTACH PARTITION ${validChild}`)
      )
    ).toBe(true);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when a partitioned child build fails', async () => {
    const partitions = [{ oid: '501', schema: 'uts', name: 'audit_events_2026_12_19' }];
    const migration = await migration0127();
    const { client, queries, applied } = fakeClient({
      partitioned: true,
      partitions,
      failOn: text => text.startsWith(`CREATE INDEX CONCURRENTLY "${INDEX}_`),
    });

    await expect(applyMigrations(client, [migration])).rejects.toThrow(
      'interrupted partitioned build'
    );
    const failed = queries.findIndex(query =>
      query.text.startsWith(`CREATE INDEX CONCURRENTLY "${INDEX}_`)
    );
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failed);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });

  it('creates a valid index directly when a partitioned table has zero child partitions (fresh DB and leftover invalid parent)', async () => {
    const migration = await migration0127();

    const freshRun = fakeClient({ partitioned: true, partitions: [] });
    await applyMigrations(freshRun.client, [migration]);

    expect(
      freshRun.queries.some(query =>
        query.text.startsWith(
          `CREATE INDEX "${INDEX}" ON ${PARENT_TABLE} USING btree ("account_id", "created_at") WHERE (account_id IS NOT NULL);`
        )
      )
    ).toBe(true);
    expect(freshRun.queries.some(query => query.text.includes(' ON ONLY '))).toBe(false);
    expect(freshRun.queries.some(query => query.text.startsWith('CREATE INDEX CONCURRENTLY'))).toBe(
      false
    );
    expect(freshRun.queries.some(query => query.text.startsWith('ALTER INDEX'))).toBe(false);
    expect(freshRun.valid.get(PARENT_QUALIFIED)).toBe(true);
    expect(freshRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const leftoverInvalidRun = fakeClient({
      partitioned: true,
      partitions: [],
      valid: { [PARENT_QUALIFIED]: false },
    });
    await applyMigrations(leftoverInvalidRun.client, [migration]);

    const dropIdx = leftoverInvalidRun.queries.findIndex(
      query => query.text === `DROP INDEX IF EXISTS ${PARENT_QUALIFIED}`
    );
    const createIdx = leftoverInvalidRun.queries.findIndex(query =>
      query.text.startsWith(`CREATE INDEX "${INDEX}" ON ${PARENT_TABLE} `)
    );
    expect(dropIdx).toBeGreaterThan(-1);
    expect(createIdx).toBeGreaterThan(dropIdx);
    expect(leftoverInvalidRun.valid.get(PARENT_QUALIFIED)).toBe(true);
    expect(leftoverInvalidRun.applied).toEqual([
      { name: migration.name, checksum: migration.checksum },
    ]);
  });

  it('handles an empty sub-partitioned table by creating its index directly before attaching to the parent', async () => {
    const subTable = '"uts"."audit_events_empty_sub"';
    const partitions: Partition[] = [
      {
        oid: '601',
        schema: 'uts',
        name: 'audit_events_empty_sub',
        relkind: 'p',
        parent: PARENT_TABLE,
      },
    ];
    const subIndex = partitionChildName(INDEX, '601', 'audit_events_empty_sub');
    const migration = await migration0127();
    const { client, queries, applied, valid } = fakeClient({ partitioned: true, partitions });

    await applyMigrations(client, [migration]);

    const parentCreate = queries.findIndex(query =>
      query.text.startsWith(`CREATE INDEX "${INDEX}" ON ONLY ${PARENT_TABLE}`)
    );
    const subCreate = queries.findIndex(query =>
      query.text.startsWith(`CREATE INDEX "${subIndex}" ON ${subTable} `)
    );
    const subAttach = queries.findIndex(
      query => query.text === `ALTER INDEX ${PARENT_QUALIFIED} ATTACH PARTITION "uts"."${subIndex}"`
    );
    expect(parentCreate).toBeGreaterThan(-1);
    expect(subCreate).toBeGreaterThan(parentCreate);
    expect(subAttach).toBeGreaterThan(subCreate);
    expect(valid.get(`"uts"."${subIndex}"`)).toBe(true);
    expect(valid.get(PARENT_QUALIFIED)).toBe(true);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });
});

function partitionChildName(
  parentName: string,
  partitionOid: string,
  partitionName: string
): string {
  // Mirrors the deterministic child index naming contract: unique, stable, <= 63 bytes.
  const hashInput = `${parentName}\0${partitionOid}`;
  const suffix = `_${hashHex(hashInput).slice(0, 10)}`;
  const budget = 63 - Buffer.byteLength(suffix, 'utf8');
  let base = '';
  for (const character of `${parentName}_${partitionName}`) {
    if (Buffer.byteLength(base + character, 'utf8') > budget) break;
    base += character;
  }
  return `${base}${suffix}`;
}

function hashHex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
