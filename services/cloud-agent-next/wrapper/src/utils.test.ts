import { describe, expect, it } from 'bun:test';
import { mapWithConcurrency } from './utils.js';

describe('mapWithConcurrency', () => {
  it('preserves an aborted signal for an empty batch', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stopped'));

    let rejection: unknown;
    try {
      await mapWithConcurrency([], 2, async () => 1, controller.signal);
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toMatchObject({ message: 'stopped' });
    expect(await mapWithConcurrency([], 2, async () => 1)).toEqual([]);
  });
});
