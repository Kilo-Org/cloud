import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';

/**
 * Identity-store access for the UTS Workers, through Hyperdrive with `pg`, the driver that
 * Cloudflare recommends for Hyperdrive and that the rest of this repository uses.
 *
 * Rules (design section 5.2):
 * * One `pg.Client` per request; Hyperdrive owns the connection pool.
 * * The Hyperdrive configs for the identity store run with caching disabled, so every read here
 *   reaches Postgres.
 * Legacy `rows` uses the extended protocol and refuses transaction control. Drizzle uses the
 * same request client, with short, explicitly bounded transactions when a write needs one.
 */

/** `pg_type.oid` values that `pg` does not decode as needed here. */
const INT8_OID = 20;
const XID8_OID = 5069;

/** `int8` and `xid8` decode to `bigint`; every other type keeps `pg`'s own parser. */
export const identityStoreTypes: pg.CustomTypesConfig = {
  getTypeParser: (oid, format): ((value: string) => unknown) => {
    const typeOid: number = oid;
    if ((typeOid === INT8_OID || typeOid === XID8_OID) && (format ?? 'text') === 'text') {
      return (value: string) => BigInt(value);
    }
    // pg types every parser as `(value: string) => any`; callers only invoke the result.
    return pg.types.getTypeParser(oid, format) as (value: string) => unknown;
  },
};

declare module 'pg' {
  // The type parameter mirrors the declaration in `@types/pg`; merged declarations must match.
  interface QueryConfig<I> {
    /**
     * `pg` reads this option at run time (`pg/lib/query.js`), but `@types/pg` does not declare it.
     * `'extended'` sends the statement over the extended protocol even without parameters, so the
     * server refuses a second statement in the same text.
     */
    queryMode?: 'extended';
  }
}

export type Statement = { text: string; values: readonly unknown[] };

const TRANSACTION_CONTROL =
  /^\s*(begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i;

/**
 * `retryable`: the database or the connection failed and the same statement can succeed later
 * (connection loss, too many connections, a lock or statement timeout, a serialization failure).
 * `permanent`: the statement itself was refused (a constraint, a privilege, bad input).
 */
export type IdentityStoreFailure = 'retryable' | 'permanent';

/** What the server or the driver said about a failure, without the row values it may quote. */
export type IdentityStoreErrorDetails = {
  sqlState: string | undefined;
  constraint: string | undefined;
  table: string | undefined;
  /** The Node or TLS error code of a failed connection, such as `ECONNREFUSED` or `ETIMEDOUT`. */
  systemCode: string | undefined;
};

/**
 * Keeps only the SQLSTATE, the constraint name, the table name and a connection failure's system
 * code. The server's error detail ("Failing row contains ...") can hold an email address, a client
 * address or a hash, so neither it nor the raw driver error travels with this error into a log or
 * an error report.
 */
export class IdentityStoreError extends Error {
  override name = 'IdentityStoreError';
  readonly failure: IdentityStoreFailure;
  /** The PostgreSQL SQLSTATE, when the server answered with one. */
  readonly sqlState: string | undefined;
  readonly constraint: string | undefined;
  readonly table: string | undefined;
  readonly systemCode: string | undefined;

  constructor(failure: IdentityStoreFailure, details: IdentityStoreErrorDetails) {
    const code = details.sqlState ?? details.systemCode;
    super(`identity store ${failure} failure${code === undefined ? '' : ` (${code})`}`);
    this.failure = failure;
    this.sqlState = details.sqlState;
    this.constraint = details.constraint;
    this.table = details.table;
    this.systemCode = details.systemCode;
  }
}

export class TransactionStatementError extends Error {
  override name = 'TransactionStatementError';
  constructor() {
    super('identity-store statements run outside multi-statement transactions');
  }
}

// `58000` is the class Hyperdrive uses for a proxy failure with no PostgreSQL code of its own.
const RETRYABLE_SQLSTATE = /^(08|53|57P0)|^(40001|40P01|55P03|57014|25P03|25P04|58000)$/;

/** A Node system or TLS error code: upper-case letters, digits and underscores only. */
const SystemErrorSchema = z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/) });

function toIdentityStoreError(error: unknown): IdentityStoreError {
  if (error instanceof pg.DatabaseError) {
    const sqlState = error.code;
    const failure =
      sqlState !== undefined && RETRYABLE_SQLSTATE.test(sqlState) ? 'retryable' : 'permanent';
    return new IdentityStoreError(failure, {
      sqlState,
      constraint: error.constraint,
      table: error.table,
      systemCode: undefined,
    });
  }
  // No SQLSTATE: the connection failed before or during the statement.
  return new IdentityStoreError('retryable', {
    sqlState: undefined,
    constraint: undefined,
    table: undefined,
    systemCode: SystemErrorSchema.safeParse(error).data?.code,
  });
}

function rethrowDrizzleError(error: unknown): never {
  if (error instanceof DrizzleQueryError) throw toIdentityStoreError(error.cause);
  throw error;
}

/**
 * The identity-store failure behind an error a statement threw inside a transaction (where the
 * handle still throws Drizzle's error), for a caller that rolls back to a savepoint; null for an
 * error that is not a statement's.
 */
export function statementFailure(error: unknown): IdentityStoreError | null {
  if (error instanceof IdentityStoreError) return error;
  if (error instanceof DrizzleQueryError) return toIdentityStoreError(error.cause);
  return null;
}

export type UtsDb = Omit<NodePgDatabase, 'transaction'>;

export function createUtsDb(client: pg.Client): UtsDb {
  return drizzle({ client });
}

/** The lock timeout every bounded transaction starts with. */
export const TRANSACTION_LOCK_TIMEOUT = '1s';

// Put the bounds in the same round trip as BEGIN, so even an interrupted caller leaves a
// bounded transaction. Hyperdrive holds this backend until COMMIT/ROLLBACK.
const DEFAULT_STATEMENT_TIMEOUT = '5s';
const BEGIN_BOUNDED = `BEGIN;
  SET LOCAL statement_timeout = '${DEFAULT_STATEMENT_TIMEOUT}';
  SET LOCAL lock_timeout = '${TRANSACTION_LOCK_TIMEOUT}';
  SET LOCAL idle_in_transaction_session_timeout = '10s';
  SET LOCAL transaction_timeout = '10s'`;

export type IdentityStoreTransactionOptions = {
  isolationLevel?: 'read committed' | 'repeatable read' | 'serializable';
  accessMode?: 'read only' | 'read write';
  /** Positive integer milliseconds for `SET LOCAL statement_timeout`, batched into `BEGIN`. */
  statementTimeoutMillis?: number;
  /** Positive integer milliseconds for `SET LOCAL lock_timeout`, batched into `BEGIN`. */
  lockTimeoutMillis?: number;
};

const MAX_TIMEOUT_MILLIS = 2_147_483_647;

function validateTimeoutMillis(name: string, value: number | undefined): void {
  if (
    value !== undefined &&
    (!Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MILLIS)
  ) {
    throw new RangeError(
      `${name} must be a positive integer no greater than ${MAX_TIMEOUT_MILLIS}`
    );
  }
}

function beginBounded(options: IdentityStoreTransactionOptions): string {
  if (
    options.isolationLevel === undefined &&
    options.accessMode === undefined &&
    options.statementTimeoutMillis === undefined &&
    options.lockTimeoutMillis === undefined
  ) {
    return BEGIN_BOUNDED;
  }
  const isolation =
    options.isolationLevel === 'repeatable read'
      ? 'REPEATABLE READ'
      : options.isolationLevel === 'serializable'
        ? 'SERIALIZABLE'
        : 'READ COMMITTED';
  const access = options.accessMode === 'read only' ? 'READ ONLY' : 'READ WRITE';
  const begin =
    options.isolationLevel === undefined && options.accessMode === undefined
      ? 'BEGIN'
      : `BEGIN TRANSACTION ISOLATION LEVEL ${isolation} ${access}`;
  const statementTimeout =
    options.statementTimeoutMillis === undefined
      ? DEFAULT_STATEMENT_TIMEOUT
      : `${options.statementTimeoutMillis}ms`;
  const lockTimeout =
    options.lockTimeoutMillis === undefined
      ? TRANSACTION_LOCK_TIMEOUT
      : `${options.lockTimeoutMillis}ms`;
  return `${begin};
  SET LOCAL statement_timeout = '${statementTimeout}';
  SET LOCAL lock_timeout = '${lockTimeout}';
  SET LOCAL idle_in_transaction_session_timeout = '10s';
  SET LOCAL transaction_timeout = '10s'`;
}

export class IdentityStore {
  readonly #client: pg.Client;
  #db: UtsDb | undefined;
  #activeQueries = 0;
  #inTransaction = false;
  #unusable = false;

  constructor(client: pg.Client) {
    this.#client = client;
  }

  #assertAvailable(): void {
    if (this.#unusable) throw toIdentityStoreError(undefined);
    if (this.#inTransaction) {
      throw new Error('Use the scoped transaction handle inside an identity-store transaction');
    }
  }

  /** Run a typed query on the request client without starting a transaction. */
  async drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>): Promise<Result> {
    this.#assertAvailable();
    this.#activeQueries++;
    try {
      return await work((this.#db ??= createUtsDb(this.#client)));
    } catch (error) {
      rethrowDrizzleError(error);
    } finally {
      this.#activeQueries--;
    }
  }

  /** Run only awaited database work here. Returned refusals commit; throws roll back. */
  async transaction<Result>(
    work: (tx: UtsDb) => PromiseLike<Result>,
    options: IdentityStoreTransactionOptions = {}
  ): Promise<Result> {
    validateTimeoutMillis('statementTimeoutMillis', options.statementTimeoutMillis);
    validateTimeoutMillis('lockTimeoutMillis', options.lockTimeoutMillis);
    this.#assertAvailable();
    if (this.#activeQueries > 0) {
      throw new Error('Await outstanding identity-store queries before starting a transaction');
    }
    this.#inTransaction = true;
    try {
      try {
        await this.#client.query(beginBounded(options));
      } catch (error) {
        // A failure in the BEGIN batch can leave the backend in an aborted transaction.
        this.#unusable = true;
        throw toIdentityStoreError(error);
      }
      try {
        const result = await work((this.#db ??= createUtsDb(this.#client)));
        const committed = await this.#client.query('COMMIT').catch((error: unknown) => {
          // A disconnect during COMMIT has an unknown outcome. Never retry here.
          throw toIdentityStoreError(error);
        });
        if (committed.command !== 'COMMIT') {
          throw new IdentityStoreError('permanent', {
            sqlState: '25P02',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        }
        return result;
      } catch (error) {
        await this.#client.query('ROLLBACK').catch(() => {
          this.#unusable = true;
        });
        rethrowDrizzleError(error);
      }
    } finally {
      this.#inTransaction = false;
    }
  }

  /** Runs one statement and validates every returned row. */
  async rows<Row extends z.ZodType>(statement: Statement, row: Row): Promise<z.output<Row>[]> {
    if (TRANSACTION_CONTROL.test(statement.text)) throw new TransactionStatementError();
    this.#assertAvailable();
    this.#activeQueries++;
    let result: pg.QueryResult;
    try {
      result = await this.#client.query({
        text: statement.text,
        values: [...statement.values],
        queryMode: 'extended',
      });
    } catch (error) {
      throw toIdentityStoreError(error);
    } finally {
      this.#activeQueries--;
    }
    return result.rows.map(value => row.parse(value));
  }

  /** Runs one statement that returns no row or one row. */
  async maybeOne<Row extends z.ZodType>(
    statement: Statement,
    row: Row
  ): Promise<z.output<Row> | null> {
    const rows = await this.rows(statement, row);
    if (rows.length > 1) throw new Error(`expected at most one row, got ${rows.length}`);
    return rows[0] ?? null;
  }
}

/** The part of a Worker's `ExecutionContext` this module uses. */
export type WaitUntil = { waitUntil(promise: Promise<unknown>): void };

/** How long a connect may take: `pg`'s own timeout cannot end a hung Workers socket. */
export const CONNECT_DEADLINE_MS = 5000;
/**
 * How long one request's whole operation may run before its client is ended and the caller
 * gets a retryable refusal: an established socket that never answers is bounded here, not
 * only by the connect deadline and the server-side statement/transaction timeouts. Expiry
 * never retries the work: a commit that raced the deadline stays uncertain, as before.
 */
export const OPERATION_DEADLINE_MS = 15_000;
/**
 * A connection shared by more than one store phase can run two bounded transactions (or a
 * transaction and a read) under one deadline, so it needs room for the combined work.
 */
export const SHARED_OPERATION_DEADLINE_MS = 30_000;

function deadlineError(): IdentityStoreError {
  return new IdentityStoreError('retryable', {
    sqlState: undefined,
    constraint: undefined,
    table: undefined,
    systemCode: 'ETIMEDOUT',
  });
}

/**
 * Opens a client and waits for `connect()` within the deadline, ending it in the background on
 * failure.
 */
async function connectClient(
  connectionString: string,
  context: WaitUntil,
  clientOptions: pg.ClientConfig,
  connectDeadlineMillis: number
): Promise<pg.Client> {
  const client = new pg.Client({ connectionString, types: identityStoreTypes, ...clientOptions });
  // An idle client can lose its backend between statements (e.g. the transaction timeout).
  // pg rejects the next query; do not emit its unsanitized connection error separately.
  client.on('error', () => undefined);
  const timedOut = Promise.withResolvers<never>();
  const deadline = setTimeout(() => timedOut.reject(deadlineError()), connectDeadlineMillis);
  try {
    await Promise.race([client.connect(), timedOut.promise]);
  } catch (error) {
    context.waitUntil(client.end().catch(() => undefined));
    throw error instanceof IdentityStoreError ? error : toIdentityStoreError(error);
  } finally {
    clearTimeout(deadline);
  }
  return client;
}

/** Runs one operation on a connected store within the operation deadline. */
async function runOperation<Result>(
  store: IdentityStore,
  work: (store: IdentityStore) => Promise<Result>,
  operationDeadlineMillis: number
): Promise<Result> {
  const operationTimedOut = Promise.withResolvers<never>();
  const operationDeadline = setTimeout(
    () => operationTimedOut.reject(deadlineError()),
    operationDeadlineMillis
  );
  try {
    return await Promise.race([work(store), operationTimedOut.promise]);
  } finally {
    clearTimeout(operationDeadline);
  }
}

/**
 * Opens one connection for one request, runs `work`, and closes the connection in the
 * background. `connectionString` is a Hyperdrive binding's `connectionString`. A connect that does
 * not finish within `connectDeadlineMillis` (default 5 s) fails as retryable, whatever the socket
 * does; `connectDeadlineMillis` is the only timeout that bounds a hung Workers socket connect, so a
 * caller that must not wait that long must pass a lower `connectDeadlineMillis`.
 * `connectionTimeoutMillis` also lets `pg` release a non-hung connect sooner, but does not bound a
 * hung Workers socket connect.
 */
export async function withIdentityStore<Result>(
  connectionString: string,
  context: WaitUntil,
  work: (store: IdentityStore) => Promise<Result>,
  options: {
    connectionTimeoutMillis?: number;
    connectDeadlineMillis?: number;
    operationDeadlineMillis?: number;
  } = {}
): Promise<Result> {
  const {
    connectDeadlineMillis = CONNECT_DEADLINE_MS,
    operationDeadlineMillis = OPERATION_DEADLINE_MS,
    ...clientOptions
  } = options;
  const client = await connectClient(
    connectionString,
    context,
    clientOptions,
    connectDeadlineMillis
  );
  try {
    return await runOperation(new IdentityStore(client), work, operationDeadlineMillis);
  } finally {
    // Ending the client invalidates the hung socket; the request itself already settled.
    context.waitUntil(client.end().catch(() => undefined));
  }
}

/** Per-call connect and operation deadline overrides for one identity-store operation. */
export type IdentityStoreAccessOptions = {
  connectionTimeoutMillis?: number;
  connectDeadlineMillis?: number;
  operationDeadlineMillis?: number;
};

/** Runs `work` with an identity-store connection: standalone, or a session's held one. */
export type IdentityStoreRun = <Result>(
  work: (store: IdentityStore) => Promise<Result>,
  options?: IdentityStoreAccessOptions
) => Promise<Result>;

/** A request's identity-store reuse scope: sequential operations share one pg.Client inside it. */
export type IdentityStoreSession = {
  /**
   * Runs `work` in this session's reuse scope. Sequential identity-store operations inside the
   * scope share one pg.Client; a request that reaches no statement opens none.
   */
  scope<Result>(work: () => Promise<Result>): Promise<Result>;
  /** Runs one operation on the held client inside a scope, or on a dedicated one outside it. */
  access: IdentityStoreRun;
  /**
   * Tracks background work (a `waitUntil` audit write) so the scope keeps its held client open
   * until the work settles. Returns the same promise.
   */
  track<Result>(work: Promise<Result>): Promise<Result>;
  /** Ends any held connection now, before external HTTP or Durable Object RPC calls. */
  release(): void;
};

const sessionReleases = new WeakMap<IdentityStore, () => void>();

/**
 * The `IdentityStore` façade for a session: each operation runs through `session.access`, and the
 * session's `release` is registered so a store handler holding the façade can end the held
 * connection before outbound HTTP calls.
 */
export function identityStoreForSession(session: IdentityStoreSession): IdentityStore {
  const store = {
    drizzle: <Result>(work: (db: UtsDb) => PromiseLike<Result>) =>
      session.access(inner => inner.drizzle(work)),
    transaction: <Result>(
      work: (tx: UtsDb) => PromiseLike<Result>,
      options?: IdentityStoreTransactionOptions
    ) => session.access(inner => inner.transaction(work, options)),
    rows: <Row extends z.ZodType>(statement: Statement, row: Row) =>
      session.access(inner => inner.rows(statement, row)),
    maybeOne: <Row extends z.ZodType>(statement: Statement, row: Row) =>
      session.access(inner => inner.maybeOne(statement, row)),
  } as unknown as IdentityStore;
  sessionReleases.set(store, () => session.release());
  return store;
}

/** Ends the session-held connection behind a store façade, when the store has one. */
export function releaseIdentityStore(store: IdentityStore): void {
  sessionReleases.get(store)?.();
}

/**
 * A request-scoped identity-store session. Inside a `scope`, sequential operations reuse one
 * lazily-opened pg.Client; outside a scope (and for overlapping concurrent calls on a busy
 * session) each operation opens and closes a dedicated client exactly as `withIdentityStore`
 * does. A thrown error, operation timeout or connection failure discards the held client so the
 * next operation starts fresh, and a background write tracked in the scope keeps the client open
 * until it settles.
 */
export function createIdentityStoreSession(
  connectionString: string,
  context: WaitUntil,
  options: {
    connectionTimeoutMillis?: number;
    connectDeadlineMillis?: number;
    operationDeadlineMillis?: number;
  } = {}
): IdentityStoreSession {
  let held: { client: pg.Client; store: IdentityStore } | null = null;
  let activeScopes = 0;
  let trackedWork = 0;
  let busy = 0;

  const endHeld = (): void => {
    if (held === null) return;
    const { client } = held;
    held = null;
    context.waitUntil(client.end().catch(() => undefined));
  };

  const maybeClose = (): void => {
    if (busy > 0 || activeScopes > 0 || trackedWork > 0) return;
    endHeld();
  };

  const reuseActive = (): boolean => activeScopes > 0 || trackedWork > 0;

  const access: IdentityStoreRun = async <Result>(
    work: (store: IdentityStore) => Promise<Result>,
    accessOptions?: IdentityStoreAccessOptions
  ): Promise<Result> => {
    const mergedOptions = accessOptions === undefined ? options : { ...options, ...accessOptions };
    if (!reuseActive() || busy > 0) {
      return await withIdentityStore(connectionString, context, work, mergedOptions);
    }
    const {
      connectDeadlineMillis: callConnectDeadline = CONNECT_DEADLINE_MS,
      operationDeadlineMillis: callOperationDeadline = OPERATION_DEADLINE_MS,
      ...callClientOptions
    } = mergedOptions;
    busy++;
    try {
      if (held === null) {
        const client = await connectClient(
          connectionString,
          context,
          callClientOptions,
          callConnectDeadline
        );
        held = { client, store: new IdentityStore(client) };
      }
      return await runOperation(held.store, work, callOperationDeadline);
    } catch (error) {
      // A thrown statement, timeout or connection failure may leave the socket unusable.
      endHeld();
      throw error;
    } finally {
      busy--;
      maybeClose();
    }
  };

  return {
    async scope<Result>(work: () => Promise<Result>): Promise<Result> {
      activeScopes++;
      try {
        return await work();
      } finally {
        activeScopes--;
        maybeClose();
      }
    },
    access,
    track<Result>(work: Promise<Result>): Promise<Result> {
      trackedWork++;
      const settle = (): void => {
        trackedWork--;
        maybeClose();
      };
      void work.then(settle, settle);
      return work;
    },
    release(): void {
      endHeld();
    },
  };
}
