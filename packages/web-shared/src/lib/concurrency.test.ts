import { mapWithConcurrency } from './concurrency';

describe('mapWithConcurrency', () => {
  test('returns an empty array without invoking the worker for empty input', async () => {
    const worker = jest.fn(async () => 1);
    await expect(mapWithConcurrency([], 4, worker)).resolves.toEqual([]);
    expect(worker).not.toHaveBeenCalled();
  });

  test('preserves input order and passes each original index', async () => {
    const items = ['a', 'b', 'c', 'd'];
    const seen: Array<[string, number]> = [];
    const results = await mapWithConcurrency(items, 4, async (item, index) => {
      await new Promise(resolve => setTimeout(resolve, (items.length - index) * 5));
      seen.push([item, index]);
      return `${index}:${item}`;
    });

    expect(results).toEqual(['0:a', '1:b', '2:c', '3:d']);
    expect(seen).toHaveLength(4);
  });

  test('processes legitimate undefined elements instead of truncating iteration', async () => {
    const items: Array<number | undefined> = [1, undefined, 3, undefined];
    const indices: number[] = [];
    const results = await mapWithConcurrency(items, 2, async (item, index) => {
      indices.push(index);
      return item === undefined ? 'missing' : item * 2;
    });

    expect(results).toEqual([2, 'missing', 6, 'missing']);
    expect(indices.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
  });

  test.each([0, -3, 2.9, Number.NaN])(
    'clamps concurrency %p so workers stay within bounds and never deadlock',
    async concurrency => {
      let active = 0;
      let maxActive = 0;
      const results = await mapWithConcurrency([1, 2, 3, 4, 5], concurrency, async item => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 2));
        active -= 1;
        return item;
      });

      expect(results).toEqual([1, 2, 3, 4, 5]);
      const expected = concurrency === 2.9 ? 2 : 1;
      expect(maxActive).toBeLessThanOrEqual(expected);
      expect(maxActive).toBeGreaterThanOrEqual(1);
    }
  );

  test('stops dispatching queued items, waits for in-flight workers, and rejects with the first error', async () => {
    const firstError = new Error('first failure');
    const secondError = new Error('second failure');
    const started: number[] = [];
    let secondFinished = false;

    const promise = mapWithConcurrency([0, 1, 2, 3], 2, async item => {
      started.push(item);
      if (item === 0) throw firstError;
      if (item === 1) {
        await new Promise(resolve => setTimeout(resolve, 15));
        secondFinished = true;
        return 'one';
      }
      if (item === 2) throw secondError;
      return 'other';
    });

    await expect(promise).rejects.toBe(firstError);
    expect(secondFinished).toBe(true);

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(started).toEqual([0, 1]);
  });

  test('rejects with a synchronous throw and does not start queued items', async () => {
    const failure = new Error('sync failure');
    const started: number[] = [];

    await expect(
      mapWithConcurrency([0, 1, 2], 1, item => {
        started.push(item);
        if (item === 0) throw failure;
        return Promise.resolve(item);
      })
    ).rejects.toBe(failure);
    expect(started).toEqual([0]);
  });

  test('rejects with a falsy rejection reason', async () => {
    const started: number[] = [];

    await expect(
      mapWithConcurrency([0, 1], 1, async item => {
        started.push(item);
        if (item === 0) return Promise.reject(undefined);
        return item;
      })
    ).rejects.toBeUndefined();
    expect(started).toEqual([0]);
  });
});
