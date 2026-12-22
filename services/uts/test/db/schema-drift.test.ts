import { UTS_ATTESTATION_TYPES } from '@kilocode/uts-contracts';
import { getTableName, is, SQL } from 'drizzle-orm';
import {
  IndexedColumn,
  PgArray,
  PgColumn,
  PgDialect,
  PgEnumColumn,
  PgTable,
  PgView,
  getTableConfig,
  getViewConfig,
  isPgEnum,
} from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditEventRowSchema } from '../../src/audit/outbox';
import * as drizzleSchema from '../../src/db/schema';
import { TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
});
afterAll(() => db.drop());

describe('src/db matches the migrated schema', () => {
  it('lists every enum with its values in database order', async () => {
    const result = await owner.query<{ name: string; values: string[] }>(
      `SELECT type.typname::text AS name,
              array_agg(enum.enumlabel::text ORDER BY enum.enumsortorder) AS values
       FROM pg_type AS type
       JOIN pg_enum AS enum ON enum.enumtypid = type.oid
       WHERE type.typnamespace = 'uts'::regnamespace
       GROUP BY type.typname
       ORDER BY type.typname`
    );
    const drizzle = Object.values<unknown>(drizzleSchema)
      .filter(isPgEnum)
      .map(type => ({ name: type.enumName, values: type.enumValues }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(result.rows).toEqual(drizzle);
    expect(result.rows.find(type => type.name === 'attestation_type')?.values).toEqual(
      UTS_ATTESTATION_TYPES
    );
    expect(result.rows.some(type => type.name === 'org_role')).toBe(false);
  });

  it('matches every audit_events column to the relay row schema', async () => {
    const { rows } = await owner.query<{ name: string }>(`
      SELECT attname::text AS name
      FROM pg_attribute
      WHERE attrelid = 'uts.audit_events'::regclass AND attnum > 0 AND NOT attisdropped
    `);
    expect(rows.map(column => column.name).sort()).toEqual(
      Object.keys(AuditEventRowSchema.shape).sort()
    );
  });
});

const tables = Object.values(drizzleSchema)
  .filter(definition => is(definition, PgTable))
  .map(definition => getTableConfig(definition));
const views = Object.values(drizzleSchema)
  .filter(definition => is(definition, PgView))
  .map(definition => getViewConfig(definition));
const dialect = new PgDialect();

function columnType(column: PgColumn): string {
  if (is(column, PgArray)) return `${columnType(column.baseColumn)}[]`;
  if (is(column, PgEnumColumn)) return `${column.enum.schema}.${column.enum.enumName}`;
  return column.getSQLType();
}

function expression(value: unknown): string | null {
  if (is(value, SQL)) return dialect.sqlToQuery(value).sql.trim();
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  throw new Error('Declare a SQL expression for a structured database default');
}

function columnShape(column: PgColumn) {
  const generated = column.generated?.as;
  return {
    name: column.name,
    type: columnType(column),
    required: column.notNull,
    identity: column.generatedIdentity?.type ?? '',
    generated: generated === undefined ? '' : 's',
    expression: expression(
      typeof generated === 'function' ? generated() : (generated ?? column.default)
    ),
  };
}

describe('Drizzle declarations match the PostgreSQL catalog', () => {
  it('covers every table and view with exact column types, nullability and DB values', async () => {
    const expected = new Map(
      [
        ...tables.map(table => ({
          relation: `${table.schema}.${table.name}`,
          kind: table.name === 'audit_events' ? 'p' : 'r',
          columns: table.columns,
        })),
        ...views.map(view => ({
          relation: `${view.schema}.${view.name}`,
          kind: 'v',
          columns: Object.values(view.selectedFields).filter(value => is(value, PgColumn)),
        })),
      ].map(({ relation, kind, columns }) => [
        relation,
        { kind, columns: columns.map(columnShape) },
      ])
    );
    const actual = await owner.query<{ relation: string; kind: string; columns: unknown }>(`
      SELECT n.nspname || '.' || r.relname AS relation, r.relkind AS kind,
        json_agg(json_build_object(
          'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
          'required', a.attnotnull, 'generated', a.attgenerated,
          'expression', btrim(pg_get_expr(d.adbin, d.adrelid), E' \\n\\t\\r'),
          'identity', CASE a.attidentity WHEN 'a' THEN 'always' WHEN 'd' THEN 'byDefault' ELSE '' END
        ) ORDER BY a.attnum) AS columns
      FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace
      JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
      WHERE n.nspname IN ('uts', 'uts_read') AND r.relkind IN ('r', 'p', 'v')
        AND NOT r.relispartition
      GROUP BY r.oid, n.nspname
    `);
    expect(actual.rows.map(row => row.relation).sort()).toEqual([...expected.keys()].sort());
    for (const { relation, ...shape } of actual.rows) {
      expect.soft(shape, relation).toEqual(expected.get(relation));
    }
  });

  it('matches named keys and checks, including foreign key order and actions', async () => {
    const expected = new Map<string, unknown>();
    for (const table of tables) {
      const add = (name: string, value: unknown) => expected.set(`${table.name}.${name}`, value);
      for (const column of table.columns) {
        if (column.primary) add(`${table.name}_pkey`, ['p', [column.name]]);
        if (column.isUnique && column.uniqueName) {
          add(column.uniqueName, ['u', [column.name], column.uniqueType === 'not distinct']);
        }
      }
      for (const key of table.primaryKeys) add(key.getName(), ['p', key.columns.map(c => c.name)]);
      for (const key of table.uniqueConstraints) {
        const name = key.getName();
        if (!name) throw new Error('Declare the database constraint name');
        add(name, ['u', key.columns.map(c => c.name), key.nullsNotDistinct]);
      }
      for (const key of table.foreignKeys) {
        const { columns, foreignColumns, foreignTable } = key.reference();
        add(key.getName(), [
          'f',
          columns.map(c => c.name),
          getTableName(foreignTable),
          foreignColumns.map(c => c.name),
          key.onUpdate ?? 'no action',
          key.onDelete ?? 'no action',
          null,
        ]);
      }
      for (const check of table.checks) add(check.name, ['c', expression(check.value)]);
    }
    // Kit cannot represent SET NULL for one member of a composite foreign key.
    expected.set('org_bot_keys.org_bot_keys_gate_pass_fkey', [
      'f',
      ['gate_pass_id', 'created_by', 'gate_pass_action'],
      'gate_passes',
      ['id', 'account_id', 'action'],
      'no action',
      'set null',
      ['gate_pass_id'],
    ]);
    expected.set('oidc_trust_policies.oidc_trust_policies_gate_pass_fkey', [
      'f',
      ['gate_pass_id', 'created_by', 'gate_pass_action'],
      'gate_passes',
      ['id', 'account_id', 'action'],
      'no action',
      'set null',
      ['gate_pass_id'],
    ]);
    const { rows } = await owner.query<{ name: string; value: unknown }>(`
      WITH actions(code, label) AS (
        VALUES ('a', 'no action'), ('r', 'restrict'), ('c', 'cascade'),
               ('n', 'set null'), ('d', 'set default')
      )
      SELECT r.relname || '.' || c.conname AS name,
        CASE c.contype
          WHEN 'c' THEN json_build_array('c', btrim(pg_get_expr(c.conbin, c.conrelid), E' \\n\\t\\r'))
          WHEN 'p' THEN json_build_array('p', keys.names)
          WHEN 'u' THEN json_build_array('u', keys.names, i.indnullsnotdistinct)
          WHEN 'f' THEN json_build_array('f', keys.names, foreign_table.relname, foreign_keys.names,
            on_update.label, on_delete.label, null_keys.names)
        END AS value
      FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
      LEFT JOIN pg_class foreign_table ON foreign_table.oid = c.confrelid
      LEFT JOIN pg_index i ON i.indexrelid = c.conindid
      LEFT JOIN actions on_update ON on_update.code = c.confupdtype::text
      LEFT JOIN actions on_delete ON on_delete.code = c.confdeltype::text
      LEFT JOIN LATERAL (
        SELECT array_agg(a.attname::text ORDER BY k.ordinality) AS names
        FROM unnest(c.conkey) WITH ORDINALITY AS k(num, ordinality)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
      ) keys ON true
      LEFT JOIN LATERAL (
        SELECT array_agg(a.attname::text ORDER BY k.ordinality) AS names
        FROM unnest(c.confkey) WITH ORDINALITY AS k(num, ordinality)
        JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num
      ) foreign_keys ON true
      LEFT JOIN LATERAL (
        SELECT array_agg(a.attname::text ORDER BY k.ordinality) AS names
        FROM unnest(c.confdelsetcols) WITH ORDINALITY AS k(num, ordinality)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
      ) null_keys ON true
      WHERE r.relnamespace = 'uts'::regnamespace AND NOT r.relispartition
        AND c.contype IN ('c', 'p', 'u', 'f')
    `);
    expect(rows.map(row => row.name).sort()).toEqual([...expected.keys()].sort());
    for (const { name, value } of rows) expect.soft(value, name).toEqual(expected.get(name));
  });

  it('matches the non-constraint indexes, including predicates and sort order', async () => {
    const expected = new Map<string, unknown>();
    for (const table of tables) {
      for (const { config } of table.indexes) {
        if (!config.name) throw new Error('Declare the database index name');
        expected.set(config.name, [
          config.method ?? 'btree',
          config.unique,
          false,
          expression(config.where),
          config.columns.map(column => {
            if (is(column, SQL)) return [expression(column), 0];
            if (!is(column, IndexedColumn)) throw new Error('Unrecognized Drizzle index column');
            return [
              column.name,
              (column.indexConfig.order === 'desc' ? 1 : 0) +
                (column.indexConfig.nulls === 'first' ? 2 : 0),
            ];
          }),
        ]);
      }
    }
    // A partial NULLS NOT DISTINCT index is custom SQL, not a Drizzle unique constraint.
    expected.set('third_party_consents_active_key', [
      'btree',
      true,
      true,
      "((status = 'active'::uts.credential_status) AND (requires_review = false))",
      [
        ['account_id', 0],
        ['client_id', 0],
        ['org_id', 0],
        ['scopes', 0],
        ['selected_sso_activation', 0],
        ['service_account_id', 0],
        ['resources', 0],
      ],
    ]);
    const { rows } = await owner.query<{ name: string; value: unknown }>(`
      SELECT idx.relname AS name, json_build_array(
        am.amname, i.indisunique, i.indnullsnotdistinct, pg_get_expr(i.indpred, i.indrelid),
        (SELECT json_agg(json_build_array(pg_get_indexdef(i.indexrelid, n, false), i.indoption[n-1])
          ORDER BY n) FROM generate_series(1, i.indnkeyatts) AS n)
      ) AS value
      FROM pg_index i JOIN pg_class r ON r.oid = i.indrelid
      JOIN pg_class idx ON idx.oid = i.indexrelid JOIN pg_am am ON am.oid = idx.relam
      WHERE r.relnamespace = 'uts'::regnamespace AND NOT r.relispartition
        AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conindid = idx.oid AND contype IN ('p', 'u', 'x'))
    `);
    expect(rows.map(row => row.name).sort()).toEqual([...expected.keys()].sort());
    for (const { name, value } of rows) expect.soft(value, name).toEqual(expected.get(name));
  });
});
