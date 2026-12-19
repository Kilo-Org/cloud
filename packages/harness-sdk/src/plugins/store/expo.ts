import type { Layer } from 'effect';
import type { SessionStore, StoreError } from '../../core/storage.js';
import type { SqlDriver, SqlMethod, SqlValue } from './driver.js';
import { layerSqliteStore } from './sqlite.js';

/**
 * The store on Expo's SQLite, which is how a React Native app reaches one.
 * It names no package. The database arrives already open, exactly as on Node,
 * and what this file needs of one is the asynchronous statement API below — so
 * an Expo database satisfies it structurally, and the plugin depends on nothing.
 *
 * Every call is asynchronous on purpose. React Native runs one JavaScript
 * thread, and a synchronous statement holds it from the first bind to the last
 * row; the async statement API does the work on a native thread instead.
 */

/**
 * The part of an Expo database this adapter uses, and the whole of what
 * `layerExpoStore` asks for.
 *
 * Naming `SQLiteDatabase` here instead would buy nothing and cost a dependency:
 * the caller passes their own database, so their compiler checks the real type
 * against this one at the call. It also lets a test supply one without a native
 * module, which is how `expo.test.ts` runs at all.
 */
interface ExpoStatement {
  readonly executeAsync: (params: SqlValue[]) => Promise<unknown>;
  readonly executeForRawResultAsync: (params: SqlValue[]) => Promise<{
    readonly getAllAsync: () => Promise<unknown[][]>;
  }>;
  readonly finalizeAsync: () => Promise<void>;
}

interface ExpoDatabase {
  readonly prepareAsync: (source: string) => Promise<ExpoStatement>;
}

/**
 * Idle statements per SQL text. The store sends a fixed set of SQL, so compiling
 * each one once and running it again is free where preparing it per call is not.
 *
 * The cap is what keeps a burst from living forever: at most `MAX_IDLE`
 * statements wait per SQL text, and an extra one is finalized instead of kept.
 */
const MAX_IDLE = 4;
/** Distinct SQL texts kept; eviction drops the least recently used pool. */
const MAX_POOLS = 64;

interface Pool {
  readonly idle: ExpoStatement[];
  /** Set when the store is released: what comes back after that is finalized. */
  closed: boolean;
}

interface PoolCache {
  readonly pools: Map<string, Pool>;
  latest: string | undefined;
}

const newPool = (cache: PoolCache, sql: string): Pool => {
  const made: Pool = { idle: [], closed: false };
  cache.pools.set(sql, made);
  cache.latest = sql;
  return made;
};

const poolFor = (cache: PoolCache, sql: string, released: boolean): Pool => {
  if (released) {
    return { idle: [], closed: true };
  }
  const held = cache.pools.get(sql);
  if (held === undefined) {
    return newPool(cache, sql);
  }
  if (cache.latest !== sql) {
    cache.pools.delete(sql);
    cache.pools.set(sql, held);
    cache.latest = sql;
  }
  return held;
};

/** Closes the oldest pool and drains its idle statements for the caller to finalize. */
const evictOldest = (pools: Map<string, Pool>): ExpoStatement[] => {
  const oldest = pools.entries().next().value;
  if (oldest === undefined) {
    return [];
  }
  const [sql, pool] = oldest;
  pools.delete(sql);
  pool.closed = true;
  return pool.idle.splice(0);
};

const evictOverflow = async (pools: Map<string, Pool>): Promise<void> => {
  const evicted = evictOldest(pools);
  if (evicted.length > 0) {
    await Promise.all(evicted.map(finalize));
  }
};

const take = async (pool: Pool, database: ExpoDatabase, sql: string): Promise<ExpoStatement> =>
  pool.idle.pop() ?? database.prepareAsync(sql);

/** A failed finalize goes when the database closes; it never replaces the call's answer or error. */
const finalize = async (statement: ExpoStatement): Promise<void> => {
  try {
    await statement.finalizeAsync();
  } catch {
    /* The handle outlives the store in the runtime, not in this object. */
  }
};

/**
 * A known cursor goes back for the next caller; one that threw is finalized,
 * because a failed run leaves it in a state a later read cannot trust. A
 * statement that comes back after release is finalized here too.
 */
const put = async (pool: Pool, statement: ExpoStatement, known: boolean): Promise<void> => {
  if (known && !pool.closed && pool.idle.length < MAX_IDLE) {
    pool.idle.push(statement);
    return;
  }
  await finalize(statement);
};

/** Finalizes what the pools hold and closes them, so nothing outlives the store. */
const release = async (pools: Map<string, Pool>): Promise<void> => {
  const held = [...pools.values()];
  pools.clear();
  for (const pool of held) {
    pool.closed = true;
  }
  await Promise.all(
    held.flatMap(pool => pool.idle.splice(0)).map(statement => finalize(statement))
  );
};

/**
 * One connection, one line at a time for writes and any number of readers: a
 * read spans two awaits, and SQLite cannot write while a cursor is open. Readers
 * share; a writer takes the connection alone, queued ahead of later readers.
 */
interface Gate {
  readonly share: <A>(work: () => Promise<A>) => Promise<A>;
  readonly alone: <A>(work: () => Promise<A>) => Promise<A>;
}

interface Queue {
  readers: number;
  writing: boolean;
  readonly waiting: { readonly write: boolean; readonly grant: () => void }[];
}

/** Serves what waits, in the order it arrived: a writer alone, readers together. */
const serve = (queue: Queue): void => {
  while (queue.waiting.length > 0) {
    const [head] = queue.waiting;
    /* A writer needs the connection empty; a reader needs no writer in it, and
       stops at one that is queued ahead of it so a stream of reads cannot keep
       a write waiting forever. */
    const blocked =
      head === undefined || (head.write ? queue.writing || queue.readers > 0 : queue.writing);
    if (blocked) {
      return;
    }
    queue.waiting.shift();
    if (head.write) {
      queue.writing = true;
    } else {
      queue.readers += 1;
    }
    head.grant();
  }
};

const gateOf = (): Gate => {
  const queue: Queue = { readers: 0, writing: false, waiting: [] };

  const acquire = (write: boolean): Promise<() => void> => {
    const { promise, resolve } = Promise.withResolvers<() => void>();
    queue.waiting.push({
      write,
      grant: () => {
        resolve(() => {
          if (write) {
            queue.writing = false;
          } else {
            queue.readers -= 1;
          }
          serve(queue);
        });
      },
    });
    serve(queue);
    return promise;
  };

  const through = async <A>(write: boolean, work: () => Promise<A>): Promise<A> => {
    const done = await acquire(write);
    try {
      return await work();
    } finally {
      done();
    }
  };

  return {
    share: work => through(false, work),
    alone: work => through(true, work),
  };
};

/**
 * One gate per database object, not per store: the mobile app builds one store
 * per organization over the one open database, and two stores that each held
 * their own gate would interleave with each other anyway.
 *
 * A `WeakMap` keys it to the database, so the gate goes away with the database
 * and nothing here keeps one alive.
 */
const gates = new WeakMap<ExpoDatabase, Gate>();

const gateOfDatabase = (database: ExpoDatabase): Gate => {
  const held = gates.get(database);
  if (held !== undefined) {
    return held;
  }
  const made = gateOf();
  gates.set(database, made);
  return made;
};

/**
 * Runs one statement and gives back what the seam expects: the rows by
 * position, from Expo's raw result, which is the shape the store maps onto the
 * selected columns. A `get` that finds nothing answers with no row: the store
 * reads at most one row through `all` and a `limit`, so the shape drizzle wants
 * back from a missing `get` is never asked for.
 */
const runOn = async (
  statement: ExpoStatement,
  params: readonly SqlValue[],
  method: SqlMethod
): Promise<{ rows: unknown[] }> => {
  const bound: SqlValue[] = [...params];
  if (method === 'run') {
    await statement.executeAsync(bound);
    return { rows: [] };
  }
  const result = await statement.executeForRawResultAsync(bound);
  const rows = await result.getAllAsync();
  return { rows: method === 'get' ? (rows[0] ?? []) : rows };
};

/**
 * Adapts a database to the driver seam.
 *
 * A run is a write and takes the connection alone; everything else shares it.
 * The store's own write queue already keeps two writes in one line, and this is
 * the other half: a read never straddles one.
 */
const expoDriver = (database: ExpoDatabase): SqlDriver => {
  const cache: PoolCache = { pools: new Map(), latest: undefined };
  const gate = gateOfDatabase(database);
  let released = false;

  const driver = (sql: string, params: readonly SqlValue[], method: SqlMethod) =>
    (method === 'run' ? gate.alone : gate.share)(async () => {
      const pool = poolFor(cache, sql, released);
      if (cache.pools.size > MAX_POOLS) {
        await evictOverflow(cache.pools);
      }
      const statement = await take(pool, database, sql);
      let known = false;
      try {
        const answer = await runOn(statement, params, method);
        known = true;
        return answer;
      } finally {
        await put(pool, statement, known);
      }
    });

  return Object.assign(driver, {
    handle: database,
    close: () => {
      released = true;
      return release(cache.pools);
    },
  });
};

/** Opens the store on a database the caller already opened, and still closes. */
const layerExpoStore = (database: ExpoDatabase): Layer.Layer<SessionStore, StoreError> =>
  layerSqliteStore(expoDriver(database));

export type { ExpoDatabase, ExpoStatement };
export { expoDriver, layerExpoStore };
