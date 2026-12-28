import type { WorkerDb } from '@kilocode/db/client';

type AnyCallable = (...args: unknown[]) => unknown;

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

function isPromise(value: object): value is Promise<unknown> {
  return value instanceof Promise;
}

function isThenable(value: object): boolean {
  return typeof Reflect.get(value, 'then') === 'function';
}

/**
 * Serializes database work for a single-connection Worker pool.
 *
 * `getWorkerDb` creates a `pg.Pool` with `max: 1` and a 15s connection timeout while statements
 * may run up to 30s. Overlapping callers therefore make the waiting caller time out at the pool
 * even though it would have succeeded once the first statement finished. Queueing operations in
 * memory instead holds the slot only for the database operation itself, so concurrent
 * non-database work can still overlap without waiting on the pool's connection timer.
 *
 * Drizzle builds queries in steps (`select()` returns a builder whose `from()` returns a
 * thenable, `insert(table).values()`, `update(table).set()`, `db.with(...)`, `db.query`), so every
 * object returned along a chain is proxied recursively. Execution is serialized when the
 * thenable is awaited, caught, finalized, or executed.
 */
export function serializeWorkerDb(db: WorkerDb): WorkerDb {
  let tail: Promise<unknown> = Promise.resolve();
  const proxies = new WeakMap<object, object>();

  const serialize = <T>(operation: () => T | PromiseLike<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };

  const invokeSerialized = (
    target: object,
    operation: AnyCallable,
    args: unknown[]
  ): Promise<unknown> => serialize(() => operation.apply(target, args) as PromiseLike<unknown>);

  function wrap(value: unknown): unknown {
    if (!isObject(value) || isPromise(value)) return value;
    return proxies.get(value) ?? createProxy(value);
  }

  function createProxy(target: object): object {
    const thenable = isThenable(target);
    const handler: ProxyHandler<object> = {
      get(inner, property, receiver) {
        if (typeof property === 'symbol') {
          const symbolValue: unknown = Reflect.get(inner, property, receiver);
          return symbolValue;
        }

        if (thenable && (property === 'then' || property === 'catch' || property === 'finally')) {
          return (...args: unknown[]) => {
            const pending = serialize(() => Promise.resolve(inner as PromiseLike<unknown>));
            const settle = pending[property] as AnyCallable;
            return settle.apply(pending, args);
          };
        }

        const value: unknown = Reflect.get(inner, property, inner);

        if (property === 'execute' && typeof value === 'function') {
          return (...args: unknown[]) => invokeSerialized(inner, value as AnyCallable, args);
        }

        if (property === 'transaction' && typeof value === 'function') {
          return (...args: unknown[]) => invokeSerialized(inner, value as AnyCallable, args);
        }

        if (typeof value === 'function') {
          return (...args: unknown[]) => wrap((value as AnyCallable).apply(inner, args));
        }

        return wrap(value);
      },
    };
    const proxy = new Proxy(target, handler);
    proxies.set(target, proxy);
    return proxy;
  }

  return createProxy(db) as unknown as WorkerDb;
}
