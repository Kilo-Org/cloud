/* eslint-disable max-lines -- Drizzle-derived SSH table metadata and row helpers share the database module */
import { z } from 'zod';

import { getTableColumns, is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';

import * as persistSchema from '@/lib/persist/schema';

import { isValidPort } from './ports';

type SshColumnMetadata = {
  readonly sqlName: string;
  readonly property: string;
  readonly dataType: string;
  readonly enumValues: readonly string[] | undefined;
  readonly required: boolean;
  readonly booleanMode: boolean;
};

type SshTableMetadata = {
  readonly table: SQLiteTable;
  readonly name: string;
  readonly columns: readonly SshColumnMetadata[];
  readonly references: readonly string[];
};

const tableMetadataCache = new WeakMap<SQLiteTable, SshTableMetadata>();

function sshTableMetadata(table: SQLiteTable): SshTableMetadata {
  const cached = tableMetadataCache.get(table);
  if (cached !== undefined) {
    return cached;
  }
  const config = getTableConfig(table);
  const propertyBySqlName = new Map(
    Object.entries(getTableColumns(table)).map(([property, column]) => [column.name, property])
  );
  const columns: SshColumnMetadata[] = config.columns.map(column => {
    const property = propertyBySqlName.get(column.name);
    if (property === undefined) {
      throw new Error(`ssh: column ${config.name}.${column.name} has no JavaScript property`);
    }
    const rawEnum: unknown = column.enumValues;
    const enumValues =
      Array.isArray(rawEnum) && rawEnum.length > 0 ? (rawEnum as readonly string[]) : undefined;
    return {
      sqlName: column.name,
      property,
      dataType: column.dataType,
      enumValues,
      required: column.notNull || column.primary,
      booleanMode: column.dataType === 'boolean',
    };
  });
  const references = config.foreignKeys.map(
    foreignKey => getTableConfig(foreignKey.reference().foreignTable).name
  );
  const metadata = { table, name: config.name, columns, references };
  tableMetadataCache.set(table, metadata);
  return metadata;
}

function orderChildFirst(tables: readonly SshTableMetadata[]): readonly SshTableMetadata[] {
  const byName = new Map(tables.map(table => [table.name, table]));
  const incoming = new Map(tables.map(table => [table.name, 0]));
  const outgoing = new Map<string, string[]>();
  for (const table of tables) {
    for (const reference of table.references) {
      if (reference !== table.name && byName.has(reference)) {
        incoming.set(reference, (incoming.get(reference) ?? 0) + 1);
        const parents = outgoing.get(table.name) ?? [];
        parents.push(reference);
        outgoing.set(table.name, parents);
      }
    }
  }
  const ready = tables
    .filter(table => incoming.get(table.name) === 0)
    .map(table => table.name)
    .sort();
  const ordered: SshTableMetadata[] = [];
  while (ready.length > 0) {
    const name = ready.shift();
    const table = name === undefined ? undefined : byName.get(name);
    if (table !== undefined) {
      ordered.push(table);
      for (const parent of outgoing.get(table.name) ?? []) {
        const remaining = (incoming.get(parent) ?? 1) - 1;
        incoming.set(parent, remaining);
        if (remaining === 0) {
          ready.push(parent);
          ready.sort();
        }
      }
    }
  }
  for (const table of tables) {
    if (!ordered.includes(table)) {
      ordered.push(table);
    }
  }
  return ordered;
}

function discoverSshTables(): readonly SshTableMetadata[] {
  const tables: SshTableMetadata[] = [];
  for (const exported of Object.values(persistSchema)) {
    if (is(exported, SQLiteTable)) {
      const metadata = sshTableMetadata(exported);
      if (metadata.name.startsWith('ssh_')) {
        tables.push(metadata);
      }
    }
  }
  return orderChildFirst(tables.sort((left, right) => left.name.localeCompare(right.name)));
}

const SSH_TABLES_CHILD_FIRST = discoverSshTables();

// eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
const SSH_TABLES_PARENT_FIRST = [...SSH_TABLES_CHILD_FIRST].reverse();

const TIMESTAMP_PROPERTIES = new Set(['createdAt', 'updatedAt', 'addedAt', 'lastConnectedAt']);

const SSH_TABLE_SCHEMAS: ReadonlyMap<SQLiteTable, z.ZodTypeAny> = (() => {
  const schemas = new Map<SQLiteTable, z.ZodTypeAny>();
  for (const table of SSH_TABLES_CHILD_FIRST) {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const column of table.columns) {
      if (column.property !== 'accountId') {
        let schema: z.ZodTypeAny = z.unknown();
        if (column.booleanMode) {
          schema = z
            .number()
            .int()
            .transform(value => value !== 0);
        } else if (column.enumValues !== undefined) {
          schema = z.enum(column.enumValues as [string, ...string[]]);
        } else if (column.dataType === 'string') {
          schema = z.string();
        } else if (column.dataType === 'number') {
          // Write paths accept any finite timestamp (for example backup imports),
          // and SQLite keeps fractional values in INTEGER-affinity columns, so
          // timestamp columns must not reject them when rows are read back.
          schema = TIMESTAMP_PROPERTIES.has(column.property)
            ? z.number().finite()
            : z.number().int();
        } else if (column.dataType === 'boolean') {
          schema = z.boolean();
        }
        shape[column.property] = column.required ? schema : schema.nullable();
      }
    }
    schemas.set(table.table, z.object(shape));
  }
  return schemas;
})();

/** What SQLite takes as a bound value here: the ssh tables hold text, numbers, and nulls. */
export type SqlValue = string | number | null;

/** The part of an Expo database these stores use, so a test can supply one. */
export type SshDatabase = {
  /** The authenticated account every row read or written through this handle belongs to. */
  readonly accountId: string;
  readonly getAllSync: <T>(source: string, params: SqlValue[]) => T[];
  readonly runSync: (source: string, params: SqlValue[]) => void;
  /** Runs `task` as one transaction: a throw rolls every write in it back. */
  readonly withTransactionSync: (task: () => void) => void;
  /** Whether this connection currently has an open transaction. */
  readonly isInTransactionSync: () => boolean;
};

/** Returns the canonical account id, or null when none was given. */
export function normalizeAccountId(accountId: string | null | undefined): string | null {
  if (!accountId) {
    return null;
  }
  const trimmed = accountId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The authenticated account a store operation runs as, failing closed when absent. */
export function requireAccountId(db: SshDatabase): string {
  const accountId = normalizeAccountId(db.accountId);
  if (accountId === null) {
    throw new Error('ssh: an authenticated account id is required');
  }
  return accountId;
}

type ReadOptions<S extends z.ZodType> = {
  db: SshDatabase;
  source: string;
  schema: S;
  params?: SqlValue[];
};

export function readRows<S extends z.ZodType>({
  db,
  source,
  schema,
  params = [],
}: ReadOptions<S>): z.infer<S>[] {
  requireAccountId(db);
  return db.getAllSync<unknown>(source, params).map(row => schema.parse(row));
}

export function readRow<S extends z.ZodType>(options: ReadOptions<S>): z.infer<S> | null {
  return readRows(options)[0] ?? null;
}

type UpdateOptions = {
  db: SshDatabase;
  table: string;
  id: string;
  updates: Record<string, SqlValue | undefined>;
};

export function updateRow({ db, table, id, updates }: UpdateOptions): void {
  const accountId = requireAccountId(db);
  const entries = Object.entries(updates).filter(
    (entry): entry is [string, SqlValue] => entry[1] !== undefined
  );
  if (entries.length === 0) {
    return;
  }
  const assignments = entries.map(([column]) => `${column} = ?`).join(', ');
  db.runSync(`update ${table} set ${assignments} where id = ? and account_id = ?`, [
    ...entries.map(([, value]) => value),
    id,
    accountId,
  ]);
}

/**
 * Deletes the leaving account's SSH rows plus any legacy unscoped rows.
 *
 * A sign-out that could not name the account deletes every row: privacy wins
 * over keeping another account's credentials through an unknown boundary.
 * Children go before parents so foreign keys stay satisfied in one transaction.
 */
export function wipeSshRows(db: SshDatabase, accountId: string | null | undefined): void {
  const account = normalizeAccountId(accountId);
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      if (account === null) {
        db.runSync(`delete from ${table.name}`, []);
      } else {
        db.runSync(`delete from ${table.name} where account_id = ? or account_id = ''`, [account]);
      }
    }
  });
}

/** Deletes legacy unscoped rows without claiming them for any account. */
export function purgeLegacySshRows(db: SshDatabase): void {
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      db.runSync(`delete from ${table.name} where account_id = ''`, []);
    }
  });
}

/**
 * Claims legacy unscoped rows for the account whose session was restored.
 *
 * A legacy known-host pin that collides with one the account already owns,
 * ignoring letter case, is dropped, leaving the account's own pin in place, and
 * duplicate legacy pins keep the first row. Everything else moves as-is.
 */
export function claimLegacySshRows(db: SshDatabase, accountId: string | null | undefined): void {
  const account = normalizeAccountId(accountId);
  if (account === null) {
    throw new Error('ssh: an authenticated account id is required to claim legacy rows');
  }
  db.withTransactionSync(() => {
    db.runSync(
      `delete from ssh_known_hosts
       where account_id = ''
         and (
           exists (
             select 1 from ssh_known_hosts existing
             where existing.account_id = ?
               and lower(existing.host_pattern) = lower(ssh_known_hosts.host_pattern)
               and existing.key_algorithm = ssh_known_hosts.key_algorithm
           )
           or exists (
             select 1 from ssh_known_hosts earlier
             where earlier.account_id = ''
               and earlier.rowid < ssh_known_hosts.rowid
               and lower(earlier.host_pattern) = lower(ssh_known_hosts.host_pattern)
               and earlier.key_algorithm = ssh_known_hosts.key_algorithm
           )
         )`,
      [account]
    );
    for (const table of SSH_TABLES_PARENT_FIRST) {
      db.runSync(`update ${table.name} set account_id = ? where account_id = ''`, [account]);
    }
  });
}

/**
 * The projected SELECT list for an ssh table, derived from its Drizzle
 * definition. The account column is always scoped separately and never
 * projected as part of the public row shape.
 */
export function sshSelectColumns(
  table: SQLiteTable,
  omit: readonly string[] = [],
  include?: readonly string[]
): string {
  const omitted = new Set<string>(omit);
  const included = include === undefined ? undefined : new Set<string>(include);
  return sshTableMetadata(table)
    .columns.filter(
      column =>
        column.property !== 'accountId' &&
        !omitted.has(column.property) &&
        !omitted.has(column.sqlName) &&
        (included === undefined || included.has(column.property) || included.has(column.sqlName))
    )
    .map(column =>
      column.sqlName === column.property
        ? column.sqlName
        : `${column.sqlName} as ${column.property}`
    )
    .join(', ');
}

type RowShape<T extends SQLiteTable> = {
  [K in Exclude<keyof T['$inferSelect'], 'accountId'>]: z.ZodType<T['$inferSelect'][K]>;
};

/** The row schema for an ssh table, built from its Drizzle column metadata. */
export function sshRowSchema<T extends SQLiteTable>(table: T): z.ZodObject<RowShape<T>> {
  const schema = SSH_TABLE_SCHEMAS.get(table);
  if (schema === undefined) {
    throw new Error(`ssh: no row schema for table ${getTableConfig(table).name}`);
  }
  return schema as z.ZodObject<RowShape<T>>;
}

/** The SQL column names for an ssh table, in Drizzle definition order. */
export function sshInsertColumns(table: SQLiteTable): readonly string[] {
  return sshTableMetadata(table).columns.map(column => column.sqlName);
}

export const portSchema = z.number().refine(isValidPort);

export function booleanValue(value: boolean | undefined): SqlValue | undefined {
  return value === undefined ? undefined : Number(value);
}
