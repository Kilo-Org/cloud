import { getTableColumns, getTableName, type InferSelectModel } from 'drizzle-orm';
import { type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

import { sshTablesChildFirst } from '@/lib/persist/schema';

import { isValidPort } from './ports';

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

type SshDrizzleTable = (typeof sshTablesChildFirst)[number];

type TableName<T> = T extends { readonly _: { readonly name: infer N extends string } }
  ? N
  : string;
export type SshTable = TableName<SshDrizzleTable>;

type TableColumnKey<T extends SshDrizzleTable> = Extract<keyof T['_']['columns'], string>;

const SSH_TABLES_CHILD_FIRST = sshTablesChildFirst.map(table =>
  getTableName(table)
) as readonly SshTable[];

function tableColumns(table: SshDrizzleTable): Record<string, AnySQLiteColumn> {
  return getTableColumns(table) as Record<string, AnySQLiteColumn>;
}

/** The SQL column names of a Drizzle table, in schema order. */
export function tableColumnNames(table: SshDrizzleTable): readonly string[] {
  return Object.values(tableColumns(table)).map(column => column.name);
}

/** A SELECT projection for a Drizzle table, aliasing snake_case to camelCase. */
export function selectColumns<T extends SshDrizzleTable>(
  table: T,
  omit: readonly TableColumnKey<T>[] = []
): string {
  const omitted = new Set<string>(omit);
  return Object.entries(tableColumns(table))
    .filter(([key]) => !omitted.has(key))
    .map(([key, column]) => (column.name === key ? column.name : `${column.name} as ${key}`))
    .join(', ');
}

export const booleanColumn = z
  .number()
  .int()
  .transform(value => value !== 0);

/* eslint-disable zod-utils/no-inline-zod-schema -- derived schemas are built once at module initialization by the ssh stores */
function baseColumnSchema(column: AnySQLiteColumn): z.ZodType {
  const enumValues = (column as { enumValues?: readonly string[] }).enumValues;
  if (enumValues) {
    return z.enum(enumValues as [string, ...string[]]);
  }
  if (column.dataType === 'boolean') {
    return booleanColumn;
  }
  if (column.dataType === 'number') {
    return column.columnType === 'SQLiteInteger' ? z.number().int() : z.number();
  }
  if (column.dataType === 'string') {
    return z.string();
  }
  throw new Error(`ssh: unsupported column type ${column.columnType}`);
}

function columnSchema(column: AnySQLiteColumn): z.ZodType {
  const schema = baseColumnSchema(column);
  return column.notNull ? schema : schema.nullable();
}

/** Builds the row Zod schema for a Drizzle table, decoding SQLite booleans. */
export function rowSchemaOf<
  T extends SshDrizzleTable,
  const OmitKeys extends readonly TableColumnKey<T>[] = [],
>(table: T, omit?: OmitKeys): z.ZodType<Omit<InferSelectModel<T>, OmitKeys[number]>> {
  const omitted = new Set<string>(omit);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, column] of Object.entries(tableColumns(table))) {
    if (!omitted.has(key)) {
      shape[key] = columnSchema(column);
    }
  }
  const schema: unknown = z.object(shape);
  return schema as z.ZodType<Omit<InferSelectModel<T>, OmitKeys[number]>>;
}
/* eslint-enable zod-utils/no-inline-zod-schema */

// eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
const SSH_TABLES_PARENT_FIRST: readonly SshTable[] = [...SSH_TABLES_CHILD_FIRST].reverse();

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
  table: SshTable;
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
        db.runSync(`delete from ${table}`, []);
      } else {
        db.runSync(`delete from ${table} where account_id = ? or account_id = ''`, [account]);
      }
    }
  });
}

/** Deletes legacy unscoped rows without claiming them for any account. */
export function purgeLegacySshRows(db: SshDatabase): void {
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      db.runSync(`delete from ${table} where account_id = ''`, []);
    }
  });
}

/**
 * Claims legacy unscoped rows for the account whose session was restored.
 *
 * A legacy known-host pin that collides with one the account already owns is
 * dropped, leaving the account's own pin in place. Everything else moves as-is.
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
         and exists (
           select 1 from ssh_known_hosts existing
           where existing.account_id = ?
             and existing.host_pattern = ssh_known_hosts.host_pattern
             and existing.key_algorithm = ssh_known_hosts.key_algorithm
         )`,
      [account]
    );
    for (const table of SSH_TABLES_PARENT_FIRST) {
      db.runSync(`update ${table} set account_id = ? where account_id = ''`, [account]);
    }
  });
}

export const portSchema = z.number().refine(isValidPort);

export function booleanValue(value: boolean | undefined): SqlValue | undefined {
  return value === undefined ? undefined : Number(value);
}
