import type { DatabaseSync } from 'node:sqlite';

type CursorRow = Record<string, unknown>;

function toSqliteParam(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value as string | number | bigint | Uint8Array | null;
}

function sqlExec(db: DatabaseSync, query: string, ...params: unknown[]) {
  const rows = db.prepare(query).all(...params.map(toSqliteParam)) as CursorRow[];
  const arrays = rows.map(row => Object.values(row));
  let index = 0;
  const iterator = {
    next: (): IteratorResult<CursorRow> =>
      index < rows.length
        ? { value: rows[index++], done: false }
        : { value: undefined as never, done: true },
  };
  return {
    toArray: () => rows,
    one: () => rows[0],
    raw: () => ({ toArray: () => arrays, one: () => arrays[0] }),
    next: () => iterator.next(),
    [Symbol.iterator]: () => iterator,
  };
}

/**
 * What the fake storage saw, for tests that assert on the shape of the SQL the
 * store issued and on the alarm it scheduled.
 */
export type FakeDoStateRecorder = {
  statements: { query: string; params: unknown[] }[];
  alarms: number[];
};

function alarmTimeMs(time: number | Date | string): number {
  if (time instanceof Date) return time.getTime();
  return typeof time === 'number' ? time : Date.parse(time);
}

/**
 * A `DurableObjectState`-shaped fake whose `sql.exec` delegates to a real
 * `node:sqlite` database, so tests run the REAL drizzle durable-sqlite driver,
 * the REAL generated migration SQL, and real SQLite semantics inside plain node
 * vitest.
 */
export function createFakeDoState(
  db: DatabaseSync,
  recorder?: FakeDoStateRecorder,
  kv: Map<string, unknown> = new Map()
) {
  let ready: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  return {
    waitUntil: (_promise: Promise<unknown>) => {},
    /** Resolves once the constructor's migration finished; lets a test drop a table safely. */
    whenReady: () => ready,
    storage: {
      sql: {
        exec: (query: string, ...params: unknown[]) => {
          recorder?.statements.push({ query, params });
          return sqlExec(db, query, ...params);
        },
      },
      transactionSync: <T>(callback: () => T): T => {
        db.exec('BEGIN');
        try {
          const result = callback();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      get: async (key: string) => kv.get(key),
      put: async (key: string, value: unknown) => {
        kv.set(key, value);
      },
      getAlarm: async () => alarm,
      setAlarm: async (time: number | Date | string) => {
        alarm = alarmTimeMs(time);
        recorder?.alarms.push(alarm);
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
    blockConcurrencyWhile: <T>(callback: () => Promise<T>): Promise<T> => {
      const migration = callback();
      ready = migration;
      return migration;
    },
  };
}
