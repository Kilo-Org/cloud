import { describe, expect, test } from '@jest/globals';
import { mapWithConcurrency } from './map-with-concurrency';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('mapWithConcurrency', () => {
  test('returns an empty array without calling fn for empty input', async () => {
    let calls = 0;
    for (const concurrency of [0, -1, Number.NaN, 3]) {
      await expect(
        mapWithConcurrency([], concurrency, async () => {
          calls += 1;
          return 1;
        })
      ).resolves.toEqual([]);
    }
    expect(calls).toBe(0);
  });

  test.each([
    ['zero', 0, 1],
    ['negative', -3, 1],
    ['NaN', Number.NaN, 1],
    ['Infinity', Number.POSITIVE_INFINITY, 5],
    ['fractional', 2.9, 2],
  ] as const)(
    'clamps %s concurrency to a valid worker count',
    async (_label, concurrency, expectedWorkers) => {
      let active = 0;
      let maxActive = 0;
      const gates = Array.from({ length: 5 }, () => deferred<void>());

      const pending = mapWithConcurrency([0, 1, 2, 3, 4], concurrency, async item => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gates[item].promise;
        active -= 1;
        return item;
      });

      await Promise.resolve();
      expect(maxActive).toBe(expectedWorkers);
      gates.forEach(gate => gate.resolve());
      await expect(pending).resolves.toEqual([0, 1, 2, 3, 4]);
      expect(maxActive).toBe(expectedWorkers);
    }
  );

  test('preserves input order and bounds in-flight work', async () => {
    let active = 0;
    let maxActive = 0;
    const results = await mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item, index) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, (5 - item) * 2));
      active -= 1;
      return `${index}:${item}`;
    });

    expect(maxActive).toBe(2);
    expect(results).toEqual(['0:0', '1:1', '2:2', '3:3', '4:4', '5:5']);
  });

  test('processes explicit undefined elements and passes indexes', async () => {
    const items = [1, undefined, 3];
    const seen: Array<[number | undefined, number]> = [];
    const results = await mapWithConcurrency(items, 2, async (item, index) => {
      seen.push([item, index]);
      return item === undefined ? `missing:${index}` : String(item);
    });

    expect(seen).toHaveLength(3);
    expect(results).toEqual(['1', 'missing:1', '3']);
  });

  test('stops dispatching and drains in-flight work when fn throws synchronously', async () => {
    const gate = deferred<void>();
    const visited: number[] = [];
    let settled = 0;

    const pending = mapWithConcurrency([0, 1, 2, 3], 2, item => {
      visited.push(item);
      if (item === 0) {
        return gate.promise.then(() => {
          settled += 1;
          return item;
        });
      }
      throw new Error('sync failure');
    });

    await Promise.resolve();
    expect(visited).toEqual([0, 1]);
    gate.resolve();
    await expect(pending).rejects.toThrow('sync failure');
    expect(visited).toEqual([0, 1]);
    expect(settled).toBe(1);
  });

  test('stops dispatching on first rejection, drains in-flight work, and rethrows the first error', async () => {
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    const bothStarted = deferred<void>();
    const visited: number[] = [];
    let inFlight = 0;
    let settled = 0;

    const pending = mapWithConcurrency([0, 1, 2, 3, 4], 2, async item => {
      visited.push(item);
      inFlight += 1;
      if (visited.length === 2) bothStarted.resolve();
      try {
        if (item === 0) {
          await firstGate.promise;
          throw new Error('first failure');
        }
        if (item === 1) {
          await secondGate.promise;
          throw new Error('second failure');
        }
        return item;
      } finally {
        inFlight -= 1;
        settled += 1;
      }
    });

    await bothStarted.promise;
    firstGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    secondGate.resolve();

    await expect(pending).rejects.toThrow('first failure');
    expect(visited).toEqual([0, 1]);
    expect(settled).toBe(2);
    expect(inFlight).toBe(0);
  });

  test('rethrows the chronologically first rejection when a later item fails before an earlier item', async () => {
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    const bothStarted = deferred<void>();
    const visited: number[] = [];

    const pending = mapWithConcurrency([0, 1, 2, 3], 2, async item => {
      visited.push(item);
      if (visited.length === 2) bothStarted.resolve();
      if (item === 0) {
        await firstGate.promise;
        throw new Error('item 0 failure');
      }
      if (item === 1) {
        await secondGate.promise;
        throw new Error('item 1 failure');
      }
      return item;
    });

    await bothStarted.promise;
    secondGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    firstGate.resolve();

    await expect(pending).rejects.toThrow('item 1 failure');
    expect(visited).toEqual([0, 1]);
  });

  test('stops dispatching when the first dispatched item throws synchronously', async () => {
    const visited: number[] = [];

    await expect(
      mapWithConcurrency([0, 1, 2], 2, item => {
        visited.push(item);
        throw new Error(`sync failure ${item}`);
      })
    ).rejects.toThrow('sync failure 0');
    expect(visited).toEqual([0]);
  });

  test('preserves falsy rejection values', async () => {
    const gate = deferred<void>();
    await expect(
      mapWithConcurrency([0, 1, 2], 2, async item => {
        if (item === 0) {
          await gate.promise;
          throw 0;
        }
        gate.resolve();
        return item;
      })
    ).rejects.toBe(0);
  });
});
