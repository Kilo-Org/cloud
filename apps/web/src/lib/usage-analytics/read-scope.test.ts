import { describe, expect, jest, test } from '@jest/globals';
import {
  currentUsageReadScope,
  UsageReadScope,
  withUsageReadScope,
} from '@/lib/usage-analytics/read-scope';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('UsageReadScope', () => {
  test('deduplicates concurrent in-flight lookups for the same key', async () => {
    const scope = new UsageReadScope({ ttlMs: 1000, now: () => 0 });
    const pending = deferred<string>();
    const load = jest.fn(() => pending.promise);

    const first = scope.get('key', load);
    const second = scope.get('key', load);

    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    pending.resolve('value');
    await expect(Promise.all([first, second])).resolves.toEqual(['value', 'value']);
  });

  test('keeps the cache bounded by evicting the oldest entry', async () => {
    const scope = new UsageReadScope({ maxSize: 2, ttlMs: 1000, now: () => 0 });
    const load = jest.fn(async (value: string) => value);

    await scope.get('a', () => load('a'));
    await scope.get('b', () => load('b'));
    await scope.get('c', () => load('c'));

    expect(scope.size).toBe(2);
    // The newest two entries stay cached and do not trigger another load.
    await expect(scope.get('b', () => load('b'))).resolves.toBe('b');
    await expect(scope.get('c', () => load('c'))).resolves.toBe('c');
    expect(load).toHaveBeenCalledTimes(3);
    // The oldest entry was evicted and must be loaded again.
    await expect(scope.get('a', () => load('a'))).resolves.toBe('a');
    expect(load).toHaveBeenCalledTimes(4);
    expect(scope.size).toBe(2);
  });

  test('evicts entries once their finite TTL has elapsed', async () => {
    let now = 0;
    const scope = new UsageReadScope({ ttlMs: 100, now: () => now });
    let loads = 0;
    const load = async () => {
      loads += 1;
      return loads;
    };

    await expect(scope.get('key', load)).resolves.toBe(1);
    now = 99;
    await expect(scope.get('key', load)).resolves.toBe(1);
    now = 100;
    await expect(scope.get('key', load)).resolves.toBe(2);
    expect(loads).toBe(2);
  });

  test('evicts a rejected lookup so a later read retries it', async () => {
    const scope = new UsageReadScope({ ttlMs: 1000, now: () => 0 });
    const failure = new Error('lookup failed');
    let loads = 0;
    const load = async () => {
      loads += 1;
      if (loads === 1) throw failure;
      return 'recovered';
    };

    await expect(scope.get('key', load)).rejects.toBe(failure);
    expect(scope.size).toBe(0);
    await expect(scope.get('key', load)).resolves.toBe('recovered');
    expect(loads).toBe(2);
  });

  test('remainingTimeoutMs clamps positive budgets and reports 0 once elapsed', () => {
    let now = 1000;
    const scope = new UsageReadScope({
      ttlMs: 1000,
      now: () => now,
      deadlineAt: 1500,
    });

    expect(scope.remainingTimeoutMs()).toBe(500);
    now = 1499.5;
    expect(scope.remainingTimeoutMs()).toBe(1);
    now = 1500;
    expect(scope.remainingTimeoutMs()).toBe(0);
  });

  test('remainingTimeoutMs is undefined without a deadline', () => {
    const scope = new UsageReadScope({ ttlMs: 1000, now: () => 0 });

    expect(scope.remainingTimeoutMs()).toBeUndefined();
  });

  test('clear drops every cached lookup', async () => {
    const scope = new UsageReadScope({ ttlMs: 1000, now: () => 0 });
    await scope.get('a', async () => 'a');
    await scope.get('b', async () => 'b');
    expect(scope.size).toBe(2);

    scope.clear();

    expect(scope.size).toBe(0);
  });
});

describe('withUsageReadScope', () => {
  test('clears the scope and restores the previous context when the work finishes', async () => {
    let scope: UsageReadScope | undefined;
    await withUsageReadScope(async () => {
      scope = currentUsageReadScope();
      await scope!.get('key', async () => 'value');
      expect(scope!.size).toBe(1);
    });

    expect(scope).toBeDefined();
    expect(scope!.size).toBe(0);
    expect(currentUsageReadScope()).toBeUndefined();
  });

  test('clears the scope when the work throws', async () => {
    let scope: UsageReadScope | undefined;
    await expect(
      withUsageReadScope(async () => {
        scope = currentUsageReadScope();
        await scope!.get('key', async () => 'value');
        throw new Error('work failed');
      })
    ).rejects.toThrow('work failed');

    expect(scope!.size).toBe(0);
    expect(currentUsageReadScope()).toBeUndefined();
  });

  test('exposes the configured deadline to work under the scope', async () => {
    await withUsageReadScope(
      async () => {
        expect(currentUsageReadScope()?.remainingTimeoutMs()).toBe(500);
      },
      { now: () => 1000, deadlineAt: 1500 }
    );
    expect(currentUsageReadScope()).toBeUndefined();
  });

  test('reuses the active scope for nested work so it keeps the deadline and cache', async () => {
    await withUsageReadScope(
      async () => {
        const outer = currentUsageReadScope()!;
        await outer.get('shared', () => 'value');

        await withUsageReadScope(
          async () => {
            expect(currentUsageReadScope()).toBe(outer);
            expect(currentUsageReadScope()?.remainingTimeoutMs()).toBe(500);
            await currentUsageReadScope()?.get('shared', () => 'other');
            expect(outer.size).toBe(1);
          },
          { now: () => 1000, deadlineAt: 1 }
        );

        expect(currentUsageReadScope()).toBe(outer);
        expect(outer.size).toBe(1);
      },
      { now: () => 1000, deadlineAt: 1500 }
    );
    expect(currentUsageReadScope()).toBeUndefined();
  });

  test('isolates concurrent scopes so requests never share lookups', async () => {
    const release = deferred<void>();
    let loads = 0;
    const run = (userId: string) =>
      withUsageReadScope(async () => {
        const scope = currentUsageReadScope();
        return await scope!.get('same-key', async () => {
          loads += 1;
          await release.promise;
          return userId;
        });
      });

    const first = run('user-1');
    const second = run('user-2');
    expect(loads).toBe(2);
    release.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual(['user-1', 'user-2']);
    expect(currentUsageReadScope()).toBeUndefined();
  });
});
