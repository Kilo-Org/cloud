import { describe, expect, it } from 'bun:test';
import { abortableSleep, mapWithConcurrency } from './utils.js';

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

describe('abortableSleep', () => {
  it('resolves immediately without registering a listener for an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    let listenerRegistered = false;
    controller.signal.addEventListener = ((...args: Parameters<typeof originalAdd>) => {
      listenerRegistered = true;
      return originalAdd(...args);
    }) as typeof controller.signal.addEventListener;

    const result = await Promise.race([
      abortableSleep(500, controller.signal).then(() => 'resolved'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 20)),
    ]);
    expect(result).toBe('resolved');
    expect(listenerRegistered).toBe(false);
  });

  it('resolves early on abort and removes its abort listener', async () => {
    const controller = new AbortController();
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
    let added = 0;
    let removed = 0;
    let abortListener: (() => void) | undefined;
    controller.signal.addEventListener = ((...args: Parameters<typeof originalAdd>) => {
      added += 1;
      abortListener = args[1] as () => void;
      return originalAdd(...args);
    }) as typeof controller.signal.addEventListener;
    controller.signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
      removed += 1;
      return originalRemove(...args);
    }) as typeof controller.signal.removeEventListener;

    const sleeping = abortableSleep(60_000, controller.signal);
    controller.abort();
    await sleeping;
    expect(added).toBe(1);
    expect(removed).toBe(1);
    expect(abortListener).toBeDefined();
  });

  it('removes the abort listener when the timer completes first', async () => {
    const controller = new AbortController();
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
    let added = 0;
    let removed = 0;
    controller.signal.addEventListener = ((...args: Parameters<typeof originalAdd>) => {
      added += 1;
      return originalAdd(...args);
    }) as typeof controller.signal.addEventListener;
    controller.signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
      removed += 1;
      return originalRemove(...args);
    }) as typeof controller.signal.removeEventListener;

    await abortableSleep(0, controller.signal);
    expect(added).toBe(1);
    expect(removed).toBe(1);
  });
});
