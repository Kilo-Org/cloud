import { describe, expect, test } from 'vitest';
import { KMS_CALL_CONCURRENCY, mapWithKmsConcurrency } from './kms-concurrency.js';

/** Yields to the other in-flight calls, so overlapping calls are visible without a timer. */
const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('mapWithKmsConcurrency', () => {
  test('keeps input order with at most KMS_CALL_CONCURRENCY calls in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 30 }, (_, index) => index);

    const results = await mapWithKmsConcurrency(items, async item => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick();
      inFlight -= 1;
      return item * 2;
    });

    expect(results).toEqual(items.map(item => item * 2));
    expect(peak).toBe(KMS_CALL_CONCURRENCY);
  });

  test('starts no further call after the first failure', async () => {
    const started: number[] = [];
    const items = Array.from({ length: 30 }, (_, index) => index);

    await expect(
      mapWithKmsConcurrency(items, async item => {
        started.push(item);
        await tick();
        if (item === 0) throw new Error('Cloud KMS unavailable');
        return item;
      })
    ).rejects.toThrow('Cloud KMS unavailable');
    expect(started.length).toBeLessThan(items.length);
  });

  test('resolves an empty list without a call', async () => {
    await expect(mapWithKmsConcurrency([], async () => 1)).resolves.toEqual([]);
  });
});
