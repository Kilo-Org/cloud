/**
 * The seam every platform adapter fills: run this SQL with these parameters and
 * give back the rows.
 *
 * That is the whole of it, which is why `node.ts` and `expo.ts` are about twenty
 * lines each and share every query in this folder.
 */

/** What this store binds to a statement. It holds text and numbers, nothing else. */
type SqlValue = string | number | null;

/** What a call asks for: a write, or one of the three read shapes. */
type SqlMethod = 'run' | 'all' | 'values' | 'get';

/**
 * Rows come back by position, not by name, which is the shape drizzle maps onto
 * the selected columns.
 *
 * `close` is for a driver that keeps native handles between calls — prepared
 * statements or pools of them, which only the platform adapter can release.
 * The store runs it when the layer is released, so nothing a driver holds
 * outlives the store. A driver that holds nothing leaves it out: the database
 * belongs to the caller, so close releases statements and never closes it.
 */
interface SqlDriver {
  (sql: string, params: readonly SqlValue[], method: SqlMethod): Promise<{ rows: unknown[] }>;
  readonly close?: () => Promise<void>;
  /** The open database this driver wraps, so stores over it share one access gate. */
  readonly handle?: object;
}

/**
 * One connection, one line at a time for writes and any number of readers: a
 * read spans two awaits, and SQLite cannot write while a cursor is open. Readers
 * share; a writer takes the connection alone, queued ahead of later readers.
 *
 * Every adapter is async, so each `await` inside a transaction lets another
 * caller's statement in — and a session and its subagent share one connection by
 * design. SQLite cannot start a transaction inside a transaction: the second
 * `BEGIN` throws, its `ROLLBACK` takes the first writer's rows with it, and the
 * first then commits nothing. A plain write that lands inside somebody else's
 * transaction is undone with it the same way. Holding the connection alone for
 * the whole transaction keeps both out, and keeps readers from observing rows
 * that have not committed yet.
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
 * One gate per database handle, not per store or per driver: a session and its
 * subagent share one connection by design, and two stores over the same handle
 * must still serialize their writes and keep reads out of open transactions.
 *
 * A `WeakMap` keys it to the handle, so the gate goes away with the database
 * and nothing here keeps one alive.
 */
const gates = new WeakMap<object, Gate>();

const gateFor = (key: object): Gate => {
  const held = gates.get(key);
  if (held !== undefined) {
    return held;
  }
  const made = gateOf();
  gates.set(key, made);
  return made;
};

/**
 * A driver and the gate every statement on it passes through.
 *
 * Reads share the connection; writes take it alone. Statements already inside
 * an exclusive write or transaction scope use the raw driver so they do not
 * acquire the gate a second time.
 */
interface Connection {
  readonly driver: SqlDriver;
  readonly read: <A>(work: () => Promise<A>) => Promise<A>;
  readonly write: <A>(work: () => Promise<A>) => Promise<A>;
}

const connectionOf = (driver: SqlDriver): Connection => {
  const gate = gateFor(driver.handle ?? driver);
  return { driver, read: gate.share, write: gate.alone };
};

/** Runs the work as one unit, so a process that dies part way leaves nothing half done. */
const transact = (connection: Connection, run: () => Promise<void>): Promise<void> =>
  connection.write(async () => {
    await connection.driver('BEGIN', [], 'run');
    try {
      await run();
      await connection.driver('COMMIT', [], 'run');
    } catch (error) {
      await connection.driver('ROLLBACK', [], 'run');
      throw error;
    }
  });

export type { Connection, Gate, SqlDriver, SqlMethod, SqlValue };
export { connectionOf, gateFor, transact };
