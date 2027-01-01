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

/**
 * Prepares each SQL text once and keeps it for the next call. A hit becomes
 * the most recent entry; at the cap the oldest entry is dropped. After release
 * a statement is prepared fresh for the call and never retained.
 */
const statementFor = (
  cache: StatementCache,
  database: DatabaseSync,
  sql: string
): StatementSync => {
  const held = cache.statements.get(sql);
  if (held !== undefined) {
    cache.statements.delete(sql);
    cache.statements.set(sql, held);
    return held;
  }
  const prepared = database.prepare(sql);
  if (!cache.released) {
    if (cache.statements.size >= MAX_STATEMENTS) {
      const oldest = cache.statements.keys().next().value;
      if (oldest !== undefined) {
        cache.statements.delete(oldest);
      }
    }
    cache.statements.set(sql, prepared);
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

/**
 * Adapts a database to the driver seam.
 *
 * A `get` that finds nothing answers with no row. The store reads at most one
 * row, through `all` and a `limit`, so the shape drizzle wants back from a
 * missing `get` is never asked for.
 *
 * A statement that throws is dropped from the cache: a failed run can leave it
 * in a state the next call cannot trust, so the retry prepares its own. The
 * database belongs to the caller and is never closed here.
 */
const nodeDriver = (database: DatabaseSync): SqlDriver => {
  const cache: StatementCache = { statements: new Map(), released: false };

  const driver = (sql: string, params: readonly SqlValue[], method: SqlMethod) => {
    const statement = statementFor(cache, database, sql);
    try {
      if (method === 'run') {
        statement.run(...params);
        return Promise.resolve({ rows: [] });
      }
      const rows = rowsOf(statement, params);
      return Promise.resolve({ rows: method === 'get' ? (rows[0] ?? []) : rows });
    } catch (error) {
      cache.statements.delete(sql);
      throw error;
    }
  };

  return Object.assign(driver, {
    handle: database,
    close: () => {
      cache.released = true;
      cache.statements.clear();
      return Promise.resolve();
    },
  });
};

/** Opens the store on a database the caller already opened, and still closes. */
const layerNodeStore = (database: DatabaseSync): Layer.Layer<SessionStore, StoreError> =>
  layerSqliteStore(nodeDriver(database));

export { layerNodeStore, nodeDriver };
