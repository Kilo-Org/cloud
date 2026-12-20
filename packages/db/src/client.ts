import { drizzle, type NodePgClient, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Logger } from 'drizzle-orm/logger';
import pg, { types } from 'pg';
import * as schema from './schema';
import { getDatabaseClientConfig } from './database-url';
import { logPoolError, poolErrorFields, type PoolErrorFields } from './pool-error';

export { logPoolError, poolErrorFields, type PoolErrorFields };

/**
 * Per-pool parsers that hand back `int8` (OID 20) as a `BigInt`.
 *
 * Drizzle's `bigint` columns read either form, but raw results here and in the export
 * paths expect a `BigInt` (https://orm.drizzle.team/docs/column-types/pg#bigint). Opt in
 * by passing this to a pool's `types`; `pg.types.setTypeParser` would instead change
 * decoding for every client in the process, including clients that never imported this
 * module. Other OIDs and the binary format keep pg's own parsers.
 */
export const databaseTypeParsers: pg.CustomTypesConfig = {
  getTypeParser: (oid, format): ((value: string) => unknown) => {
    if (oid === types.builtins.INT8 && (format ?? 'text') === 'text') {
      return (value: string) => BigInt(value);
    }
    // pg types every parser as `(value: string) => any`; callers only invoke the result.
    return types.getTypeParser(oid, format) as (value: string) => unknown;
  },
};

export type CreateDrizzleClientOptions = {
  connectionString: string;
  /**
   * Pool settings this client does not derive itself. `types` is left out of the type because the
   * pool is created with the module's `databaseTypeParsers`, which raw results and the export paths
   * expect. Every connection key is left out too: the pool is built from this client's
   * `connectionString` argument (`user`, `password`, `host`, `port`, `database`) and from its
   * dedicated `ssl` option, and both stay authoritative: a value widened to `pg.PoolConfig` still
   * assigns, and the pool applies its own values after it.
   */
  poolConfig?: Omit<
    Partial<pg.PoolConfig>,
    'types' | 'connectionString' | 'user' | 'password' | 'host' | 'port' | 'database' | 'ssl'
  >;
  logger?: boolean | Logger;
  /**
   * Replaces the TLS settings that `getDatabaseClientConfig` derives from the connection string
   * and `DATABASE_CA`. The override is intentional: local and test PostgreSQL servers are often
   * plaintext, and `DATABASE_CA` in the environment would otherwise force TLS on them.
   */
  ssl?: { ca: string } | false;
  /**
   * Handles idle-client errors emitted on the pool. The default logs only the sanitized
   * error name and SQLSTATE code; the message and connection settings are never logged.
   */
  onPoolError?: (error: Error) => void;
};

export type DrizzleClient = ReturnType<typeof createDrizzleClient>;

export function createDrizzleClient(options: CreateDrizzleClientOptions) {
  const { connectionString, poolConfig = {}, logger = false, ssl, onPoolError } = options;

  const baseConfig = getDatabaseClientConfig(connectionString, ssl);

  // The option type reserves these keys; a value widened to `pg.PoolConfig` is overridden here.
  // pg applies a `connectionString` after the explicit fields, so keep it undefined.
  const pool = new pg.Pool({
    ...poolConfig,
    ...baseConfig,
    types: databaseTypeParsers,
    connectionString: undefined,
  });
  // Without a listener pg's idle-client `error` event is an uncaught exception that
  // crashes the whole process, for example on a replica FATAL 40001.
  pool.on('error', onPoolError ?? (error => logPoolError('database', error)));

  const db = drizzle(pool, { schema, logger });

  return { db, pool, schema };
}

/**
 * Bounds for every transaction that a Worker DB client starts. Hyperdrive pools in transaction
 * mode and resets `SET` state when it returns a connection to its pool, and it does not apply
 * settings sent at connection startup. So the bounds are `SET LOCAL`
 * statements in the same message as `BEGIN`, and a Worker that stops right after `BEGIN` still
 * leaves a transaction that PostgreSQL ends. `lock_timeout` bounds row-lock and advisory-lock
 * waits. The git-token-service disconnect flow holds the GitHub identity and grant advisory locks
 * across two consecutive 10 s GitHub requests, so a Worker that waits for those locks can fail
 * with `55P03` after 10 s. The idle bound stays above those two requests, the longest awaited
 * non-database step inside a Worker transaction.
 */
export const workerTransactionBoundsSql =
  "SET LOCAL lock_timeout = '10s'; SET LOCAL idle_in_transaction_session_timeout = '30s'";

const transactionStart = /^begin\b/i;

function isTextQueryConfig(config: unknown): config is pg.QueryConfig {
  return (
    typeof config === 'object' &&
    config !== null &&
    'text' in config &&
    typeof config.text === 'string' &&
    !('submit' in config)
  );
}

function withTransactionBounds(config: unknown): unknown {
  if (typeof config === 'string') {
    return transactionStart.test(config) ? `${config}; ${workerTransactionBoundsSql}` : config;
  }
  if (isTextQueryConfig(config) && transactionStart.test(config.text)) {
    return { ...config, text: `${config.text}; ${workerTransactionBoundsSql}` };
  }
  return config;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/**
 * drizzle sends `BEGIN` before the `try` block that releases the connection, so a failed `BEGIN`
 * leaves the pool's only connection checked out and every later query on the client waits for
 * it. The forwarder releases the connection with the error, and the pool closes it.
 */
function boundTransactionStarts(client: pg.PoolClient): void {
  // pg types `query` as overloads. This forwarder changes only the text of a transaction start.
  const query = client.query.bind(client) as (config: unknown, ...rest: unknown[]) => unknown;
  client.query = ((config: unknown, ...rest: unknown[]) => {
    const boundedConfig = withTransactionBounds(config);
    const result = query(boundedConfig, ...rest);
    if (boundedConfig === config || !isThenable(result)) return result;
    return result.then(undefined, (error: unknown) => {
      client.release(error instanceof Error ? error : true);
      throw error;
    });
  }) as typeof client.query;
}

/**
 * pg emits `error` on a checked-out connection that fails between statements, for example when
 * PostgreSQL ends an idle transaction. pg still rejects the queries that use the failed
 * connection. Only this failure is reported.
 *
 * pg-pool forwards errors of connections that are not checked out to the pool. With `maxUses: 1`
 * no connection waits idle in the pool. So these are connections that the pool released and
 * closes, where the Workers socket emits `error`, or connections that failed to connect, whose
 * error the caller already received. Without listeners each of these events is an uncaught
 * exception.
 */
function reportConnectionErrors(pool: pg.Pool): void {
  const released = new WeakSet<pg.PoolClient>();
  pool.on('release', (_error, client) => released.add(client));
  pool.on('connect', client => {
    client.on('error', error => {
      if (released.has(client)) return;
      console.warn('Worker database connection failed', poolErrorFields(error));
    });
  });
  pool.on('error', (error: Error, client?: pg.PoolClient) => {
    // pg-pool emits this when an idle client closes after its single use; that is the
    // expected `maxUses: 1` teardown, not a connection failure to report.
    if (client && released.has(client)) return;
    logPoolError('worker', error);
  });
}

/**
 * Settings `getWorkerDb` fixes for every pool it creates: the connection string, `max: 1` because
 * Hyperdrive owns pooling, `maxUses: 1` so a released connection closes at once instead of
 * staying open for the pool's idle timeout, which in a Durable Object can outlive the request,
 * and `types` because the pool is created with the module's int8 parser. The transaction bounds in `workerTransactionBoundsSql` replace the startup settings for
 * lock and idle-in-transaction timeouts. The type reserves all of these, and `getWorkerDb` applies
 * its values after the caller's options.
 */
export type GetWorkerDbOptions = Omit<
  pg.PoolConfig,
  | 'connectionString'
  | 'max'
  | 'maxUses'
  | 'types'
  | 'lock_timeout'
  | 'idle_in_transaction_session_timeout'
>;

/**
 * Default bound on the wait for the pool's only connection, including connection setup. It
 * matches Hyperdrive's initial connection timeout. Without it a query that waits behind a
 * connection that is never released waits forever. Callers can set a shorter bound.
 */
const workerConnectionTimeoutMillis = 15_000;

type WorkerDatabase = NodePgDatabase<typeof schema> & { $client: pg.Pool };
type WorkerTransaction = Parameters<Parameters<WorkerDatabase['transaction']>[0]>[0];
type WorkerTransactionCallback = Parameters<WorkerDatabase['transaction']>[0];
type WorkerTransactionConfig = Parameters<WorkerDatabase['transaction']>[1];

function defineLazyQuery(target: object, createQuery: () => object): void {
  let relationalQueries: object | undefined;
  Object.defineProperty(target, 'query', {
    configurable: true,
    enumerable: true,
    get() {
      relationalQueries ??= createQuery();
      return relationalQueries;
    },
  });
}

function defineLazyTransactionQuery(tx: WorkerTransaction): void {
  // Drizzle constructs relational query builders from the session's client. Build them against
  // the transaction's checked-out connection so tx.query stays inside the transaction instead of
  // routing through the pool's max: 1 connection.
  defineLazyQuery(tx, () => {
    const { session } = tx as unknown as { session: { client: NodePgClient } };
    return drizzle(session.client, { schema }).query;
  });

  const transaction = tx.transaction.bind(tx);
  tx.transaction = ((callback: WorkerTransactionCallback) =>
    transaction(async nested => {
      defineLazyTransactionQuery(nested);
      return callback(nested);
    })) as WorkerTransaction['transaction'];
}

/**
 * Convenience wrapper for Cloudflare Workers using Hyperdrive. Pass
 * env.HYPERDRIVE.connectionString directly. Return a fresh wrapper per call so request/DO-bound
 * I/O state never crosses contexts.
 */
export function getWorkerDb(connectionString: string, options: GetWorkerDbOptions = {}) {
  const pool = new pg.Pool({
    connectionTimeoutMillis: workerConnectionTimeoutMillis,
    ...options,
    ...(options.ssl && {
      ssl: { ...(options.ssl === true ? {} : options.ssl), minVersion: 'TLSv1.3' as const },
    }),
    connectionString,
    max: 1,
    maxUses: 1,
    types: databaseTypeParsers,
  });
  pool.on('connect', boundTransactionStarts);
  reportConnectionErrors(pool);

  const db = drizzle(pool) as unknown as WorkerDatabase;
  defineLazyQuery(db, () => drizzle(pool, { schema }).query);

  const transaction = db.transaction.bind(db);
  db.transaction = ((callback: WorkerTransactionCallback, config?: WorkerTransactionConfig) =>
    transaction(async tx => {
      defineLazyTransactionQuery(tx);
      return callback(tx);
    }, config)) as WorkerDatabase['transaction'];

  return db;
}

export type WorkerDb = ReturnType<typeof getWorkerDb>;

export { pg };
