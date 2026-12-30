import { pg } from '@kilocode/db/pg';

// Shared through globalThis so jest.resetModules() / jest.isolateModules() cannot lose
// dirty-database tracking: a module copy dropped from the registry still leaves the flag.
const DB_TOUCHED = Symbol.for('kilocode.test.dbTouched');
const PG_TOUCH_TRACKED = Symbol.for('kilocode.test.pgTouchTracked');

type GlobalStore = { [key: symbol]: boolean | undefined };

/** Marks that this process ran a real Postgres query or opened a connection. */
export function markDbTouched(): void {
  (globalThis as unknown as GlobalStore)[DB_TOUCHED] = true;
}

/** Whether any real Postgres query or connection ran since the last reset. */
export function wasDbTouched(): boolean {
  return (globalThis as unknown as GlobalStore)[DB_TOUCHED] === true;
}

/** Clears the lazy DB-touch flag, so a unit-only test file can skip database cleanup. */
export function resetDbTouched(): void {
  (globalThis as unknown as GlobalStore)[DB_TOUCHED] = false;
}

// Every real query goes through a Pool or Client prototype, whether it comes from drizzle,
// a transaction, raw SQL, or a directly constructed pg client. Wrapping the prototypes marks
// every database use without false negatives; each wrapper forwards the call unchanged.
type TouchedPgPrototype = {
  query: (this: object, ...args: unknown[]) => unknown;
  connect: (this: object, ...args: unknown[]) => unknown;
};

function trackPgTouches(prototype: object): void {
  const tracked = prototype as unknown as { [key: symbol]: boolean | undefined };
  if (tracked[PG_TOUCH_TRACKED]) return;
  tracked[PG_TOUCH_TRACKED] = true;
  const target = prototype as unknown as TouchedPgPrototype;
  const query = target.query;
  const connect = target.connect;
  target.query = function (this: object, ...args: unknown[]) {
    markDbTouched();
    return Reflect.apply(query, this, args);
  };
  target.connect = function (this: object, ...args: unknown[]) {
    markDbTouched();
    return Reflect.apply(connect, this, args);
  };
}

trackPgTouches(pg.Pool.prototype);
trackPgTouches(pg.Client.prototype);
