import { pg } from '@kilocode/db/pg';

// Shared through globalThis so jest.resetModules() / jest.isolateModules() cannot lose
// dirty-database tracking: a module copy dropped from the registry still leaves the flag.
const DB_TOUCHED = Symbol.for('kilocode.test.dbTouched');
const DB_TOUCHED_NAMES = Symbol.for('kilocode.test.dbTouchedNames');
const PG_TOUCH_TRACKED = Symbol.for('kilocode.test.pgTouchTracked');
const UNKNOWN_DB_NAME = '<unknown>';
const EMPTY_TOUCHED_DB_NAMES: ReadonlySet<string> = new Set();

type GlobalStore = { [key: symbol]: boolean | Set<string> | undefined };

function touchedDbNames(): Set<string> {
  const store = globalThis as unknown as GlobalStore;
  const existing = store[DB_TOUCHED_NAMES];
  if (existing instanceof Set) return existing;
  const created = new Set<string>();
  store[DB_TOUCHED_NAMES] = created;
  return created;
}

/** Marks that this process ran a real Postgres query or opened a connection. */
export function markDbTouched(): void {
  (globalThis as unknown as GlobalStore)[DB_TOUCHED] = true;
}

/** Whether any real Postgres query or connection ran since the last reset. */
export function wasDbTouched(): boolean {
  return (globalThis as unknown as GlobalStore)[DB_TOUCHED] === true;
}

/**
 * The database names this process queried or connected to since the last reset. A connection
 * whose database cannot be determined records `<unknown>` so fail-closed checks cannot miss it.
 */
export function getTouchedDbNames(): ReadonlySet<string> {
  const existing = (globalThis as unknown as GlobalStore)[DB_TOUCHED_NAMES];
  return existing instanceof Set ? existing : EMPTY_TOUCHED_DB_NAMES;
}

/** Clears the lazy DB-touch flag and recorded database names, so a unit-only test file can skip cleanup. */
export function resetDbTouched(): void {
  const store = globalThis as unknown as GlobalStore;
  store[DB_TOUCHED] = false;
  const names = store[DB_TOUCHED_NAMES];
  if (names instanceof Set) names.clear();
}

// Every real query goes through a Pool or Client prototype, whether it comes from drizzle,
// a transaction, raw SQL, or a directly constructed pg client. Wrapping the prototypes marks
// every database use without false negatives; each wrapper forwards the call unchanged.
type TouchedPgPrototype = {
  query: (this: object, ...args: unknown[]) => unknown;
  connect: (this: object, ...args: unknown[]) => unknown;
};

// pg.Client exposes `database`; pg.Pool exposes it under `options.database`.
function databaseNameOf(target: unknown): string {
  if (typeof target !== 'object' || target === null) return UNKNOWN_DB_NAME;
  let raw: unknown;
  if ('database' in target) {
    raw = target.database;
  } else if (
    'options' in target &&
    typeof target.options === 'object' &&
    target.options !== null &&
    'database' in target.options
  ) {
    raw = target.options.database;
  }
  return typeof raw === 'string' && raw.length > 0 ? raw : UNKNOWN_DB_NAME;
}

function markPgTargetTouched(target: object): void {
  markDbTouched();
  touchedDbNames().add(databaseNameOf(target));
}

function trackPgTouches(prototype: object): void {
  const tracked = prototype as unknown as { [key: symbol]: boolean | undefined };
  if (tracked[PG_TOUCH_TRACKED]) return;
  tracked[PG_TOUCH_TRACKED] = true;
  const target = prototype as unknown as TouchedPgPrototype;
  const query = target.query;
  const connect = target.connect;
  target.query = function (this: object, ...args: unknown[]) {
    markPgTargetTouched(this);
    return Reflect.apply(query, this, args);
  };
  target.connect = function (this: object, ...args: unknown[]) {
    markPgTargetTouched(this);
    return Reflect.apply(connect, this, args);
  };
}

trackPgTouches(pg.Pool.prototype);
trackPgTouches(pg.Client.prototype);
