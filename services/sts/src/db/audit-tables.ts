import type { AuditEvent } from '@kilocode/sts-contracts';
import { getTableConfig, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * The audit log each Durable Object keeps, its relay watermark, and when rows past retention
 * were last deleted. Every schema that owns an audit stream re-exports these same tables, so
 * `AuditLog` reads one shape everywhere.
 */
export const auditEvent = sqliteTable('audit_event', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  event: text('event', { mode: 'json' }).$type<AuditEvent>().notNull(),
  createdAt: integer('created_at').notNull(),
});

/** One row, id 1: the highest sequence the queue accepted. */
export const auditWatermark = sqliteTable('audit_watermark', {
  id: integer('id').primaryKey(),
  relayedSeq: integer('relayed_seq').notNull(),
});

/** One row, id 1: when rows past retention were last deleted. */
export const auditPrune = sqliteTable('audit_prune', {
  id: integer('id').primaryKey(),
  prunedAt: integer('pruned_at').notNull(),
});

export type SqliteTableSpec = {
  readonly name: string;
  readonly columns: readonly (readonly [column: string, definition: string])[];
  readonly primaryKey?: readonly string[];
  readonly indexes?: readonly {
    readonly name: string;
    readonly columns: readonly string[];
    readonly unique?: boolean;
  }[];
};

type RuntimeSQLiteColumn = {
  readonly name: string;
  getSQLType(): string;
  readonly notNull: boolean;
  readonly primary: boolean;
  readonly autoIncrement?: boolean;
  readonly hasDefault: boolean;
  readonly default?: unknown;
  readonly defaultFn?: unknown;
  readonly isUnique?: boolean;
  readonly generated?: unknown;
};

type RuntimeSQLiteTableConfig = {
  readonly name: string;
  readonly columns: readonly RuntimeSQLiteColumn[];
  readonly primaryKeys: readonly { readonly columns: readonly unknown[] }[];
  readonly foreignKeys: readonly unknown[];
  readonly checks: readonly unknown[];
  readonly uniqueConstraints: readonly unknown[];
  readonly indexes: readonly {
    readonly config: {
      readonly name: string;
      readonly columns: readonly unknown[];
      readonly unique?: boolean;
      readonly where?: unknown;
    };
  }[];
};

type SqliteTableInput = Parameters<typeof getTableConfig>[0];

function columnName(table: string, column: unknown, context: string): string {
  if (
    typeof column === 'object' &&
    column !== null &&
    'name' in column &&
    typeof column.name === 'string'
  ) {
    return column.name;
  }
  throw new Error(`sqliteTableSpec: ${table} ${context} contains a non-column expression`);
}

function defaultSql(table: string, column: RuntimeSQLiteColumn): string {
  if (column.defaultFn !== undefined) {
    throw new Error(`sqliteTableSpec: ${table}.${column.name} uses a non-literal default`);
  }
  // `primaryKey()` marks `hasDefault` for Drizzle inserts without giving the column a SQL
  // default, so an absent value represents no DEFAULT clause rather than an expression.
  if (!column.hasDefault || column.default === undefined) return '';
  const value = column.default;
  if (value === null) return ' DEFAULT NULL';
  switch (typeof value) {
    case 'string':
      return ` DEFAULT '${value.replaceAll("'", "''")}'`;
    case 'number':
      if (!Number.isFinite(value)) {
        throw new Error(`sqliteTableSpec: ${table}.${column.name} uses a non-literal default`);
      }
      return ` DEFAULT ${value}`;
    case 'bigint':
      return ` DEFAULT ${value.toString()}`;
    case 'boolean':
      return ` DEFAULT ${value ? 1 : 0}`;
    default:
      throw new Error(`sqliteTableSpec: ${table}.${column.name} uses a non-literal default`);
  }
}

function columnDefinition(table: string, column: RuntimeSQLiteColumn): string {
  if (column.generated != null) {
    throw new Error(
      `sqliteTableSpec: ${table}.${column.name} uses an unsupported generated column`
    );
  }
  const primary = column.primary ? ' PRIMARY KEY' : '';
  const autoIncrement = column.autoIncrement === true ? ' AUTOINCREMENT' : '';
  if (autoIncrement !== '' && primary === '') {
    throw new Error(
      `sqliteTableSpec: ${table}.${column.name} uses AUTOINCREMENT without PRIMARY KEY`
    );
  }
  const notNull = column.primary || column.notNull ? ' NOT NULL' : '';
  const unique = column.isUnique === true ? ' UNIQUE' : '';
  return `${column.getSQLType().toUpperCase()}${primary}${autoIncrement}${notNull}${unique}${defaultSql(table, column)}`;
}

/**
 * Derive the cold-start DDL shape from a canonical Drizzle SQLite table so Durable Objects
 * cannot drift from the schema their Drizzle queries use. Unrepresentable schema features
 * fail loudly instead of being silently omitted.
 */
export function sqliteTableSpec(table: SqliteTableInput): SqliteTableSpec {
  const config = getTableConfig(table) as unknown as RuntimeSQLiteTableConfig;
  for (const [feature, entries] of [
    ['foreign keys', config.foreignKeys],
    ['checks', config.checks],
    ['unique constraints', config.uniqueConstraints],
  ] as const) {
    if (entries.length > 0) {
      throw new Error(`sqliteTableSpec: ${config.name} uses unsupported ${feature}`);
    }
  }
  if (config.primaryKeys.length > 1) {
    throw new Error(`sqliteTableSpec: ${config.name} has multiple primary keys`);
  }
  const compositePK = config.primaryKeys[0];
  if (compositePK !== undefined && config.columns.some(column => column.primary)) {
    throw new Error(`sqliteTableSpec: ${config.name} mixes inline and composite primary keys`);
  }
  const primaryKey = compositePK?.columns.map(column =>
    columnName(config.name, column, 'primary key')
  );
  const columns = config.columns.map(
    column => [column.name, columnDefinition(config.name, column)] as const
  );
  const indexes = config.indexes.map(({ config: index }) => {
    if (index.where !== undefined) {
      throw new Error(`sqliteTableSpec: ${config.name}.${index.name} uses a partial index`);
    }
    const indexColumns = index.columns.map(column =>
      columnName(config.name, column, `index ${index.name}`)
    );
    return index.unique === true
      ? { name: index.name, columns: indexColumns, unique: true }
      : { name: index.name, columns: indexColumns };
  });
  return {
    name: config.name,
    columns,
    ...(primaryKey !== undefined ? { primaryKey } : {}),
    ...(indexes.length > 0 ? { indexes } : {}),
  };
}

/** Canonical audit tables expressed as DDL specs for Durable Object cold starts. */
export const AUDIT_TABLE_SPECS: readonly SqliteTableSpec[] = [
  auditEvent,
  auditWatermark,
  auditPrune,
].map(sqliteTableSpec);
