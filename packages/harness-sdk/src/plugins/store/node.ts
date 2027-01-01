import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Layer } from 'effect';
import type { SessionStore, StoreError } from '../../core/storage.js';
import type { SqlDriver, SqlMethod, SqlValue } from './driver.js';
import { layerSqliteStore } from './sqlite.js';

/**
 * The store on Node's own SQLite. This file is one of the two in the package
 * that name a platform, which is why it is a plugin and why nothing else
 * imports it.
 *
 * `node:sqlite` needs Node 22.13, which is where it stopped asking for
 * `--experimental-sqlite`. On 22.5 to 22.12 the import fails without the flag,
 * and before 22.5 the module does not exist.
 */

/** Distinct SQL texts kept; eviction drops the least recently used statement. */
const MAX_STATEMENTS = 64;

interface StatementCache {
  readonly statements: Map<string, StatementSync>;
  released: boolean;
}

/** `close` is newer than the oldest Node this package supports, so it is optional. */
interface ClosableStatement {
  readonly all: StatementSync['all'];
  close?: () => void;
}

const closeStatement = (statement: StatementSync): void => {
  const closable: ClosableStatement = statement;
  closable.close?.();
};

/** Moves a statement to the most recent position, preparing it for eviction last. */
const touch = (cache: StatementCache, sql: string, statement: StatementSync): StatementSync => {
  cache.statements.delete(sql);
  cache.statements.set(sql, statement);
  return statement;
};

/** Drops and closes the oldest statement once the cache is over its cap. */
const evictOldest = (statements: Map<string, StatementSync>): void => {
  if (statements.size <= MAX_STATEMENTS) {
    return;
  }
  const oldest = statements.keys().next().value;
  if (oldest === undefined) {
    return;
  }
  const statement = statements.get(oldest);
  statements.delete(oldest);
  if (statement !== undefined) {
    closeStatement(statement);
  }
};

/**
 * Prepares each SQL text once and keeps it for the next call. A hit becomes
 * the most recent entry; at the cap the oldest entry is closed and dropped.
 * After release a statement is prepared fresh for the call and never retained.
 */
const statementFor = (
  cache: StatementCache,
  database: DatabaseSync,
  sql: string
): StatementSync => {
  const held = cache.statements.get(sql);
  if (held !== undefined) {
    return touch(cache, sql, held);
  }
  const prepared = database.prepare(sql);
  if (!cache.released) {
    cache.statements.set(sql, prepared);
    evictOldest(cache.statements);
  }
  return prepared;
};

/**
 * Rows come back as arrays rather than objects, because that is what the seam
 * is defined in: the reader maps them onto columns by position.
 *
 * SQLite fills the object in the order the columns were selected, so reading
 * the values back off it recovers that order. Two columns of one name would
 * collapse into one key, which no query here can produce: every read selects
 * from a single table and joins nothing.
 */
const rowsOf = (statement: StatementSync, params: readonly SqlValue[]): unknown[][] =>
  statement.all(...params).map(Object.values);

const runStatement = (
  statement: StatementSync,
  params: readonly SqlValue[],
  method: SqlMethod
): { readonly rows: unknown[] } => {
  if (method === 'run') {
    statement.run(...params);
    return { rows: [] };
  }
  const rows = rowsOf(statement, params);
  return { rows: method === 'get' ? (rows[0] ?? []) : rows };
};

const closeAll = (statements: Map<string, StatementSync>): void => {
  for (const statement of statements.values()) {
    closeStatement(statement);
  }
  statements.clear();
};

/**
 * Adapts a database to the driver seam.
 *
 * A `get` that finds nothing answers with no row. The store reads at most one
 * row, through `all` and a `limit`, so the shape drizzle wants back from a
 * missing `get` is never asked for.
 *
 * A statement that throws is dropped from the cache and closed: a failed run
 * can leave it in a state the next call cannot trust, so the retry prepares its
 * own. The database belongs to the caller and is never closed here.
 */
const nodeDriver = (database: DatabaseSync): SqlDriver => {
  const cache: StatementCache = { statements: new Map(), released: false };

  const driver = (sql: string, params: readonly SqlValue[], method: SqlMethod) => {
    const statement = statementFor(cache, database, sql);
    let failed = false;
    try {
      return Promise.resolve(runStatement(statement, params, method));
    } catch (error) {
      failed = true;
      cache.statements.delete(sql);
      throw error;
    } finally {
      if (failed || cache.released) {
        closeStatement(statement);
      }
    }
  };

  return Object.assign(driver, {
    handle: database,
    close: () => {
      cache.released = true;
      closeAll(cache.statements);
      return Promise.resolve();
    },
  });
};

/** Opens the store on a database the caller already opened, and still closes. */
const layerNodeStore = (database: DatabaseSync): Layer.Layer<SessionStore, StoreError> =>
  layerSqliteStore(nodeDriver(database));

export { layerNodeStore, nodeDriver };
