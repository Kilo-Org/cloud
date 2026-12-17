import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdmissionQueue } from './build-scm.js';

describe('build admission queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases the queue when an admission stalls', async () => {
    const queue = createAdmissionQueue();
    const stalled = queue.serial(() => new Promise<never>(() => {}));
    const stalledResult = stalled.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const next = queue.serial(async () => 'admitted');

    await vi.advanceTimersByTimeAsync(10_000);

    expect(await stalledResult).toBeInstanceOf(Error);
    await expect(next).resolves.toBe('admitted');
  });

  it('expires a waiting admission on its own while earlier ones still run', async () => {
    const queue = createAdmissionQueue();
    const slow = () => new Promise<string>(resolve => setTimeout(() => resolve('done'), 10_000));
    const first = queue.serial(slow);
    const second = queue.serial(slow);
    const third = vi.fn(async () => 'late');
    const waiting = queue.serial(third).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(await waiting).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBe('done');
    await expect(second).resolves.toBe('done');
    expect(third).not.toHaveBeenCalled();
  });

  it('refuses to store the result of an admission whose turn expired', async () => {
    const queue = createAdmissionQueue();
    let release = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let stored: 'stored' | 'refused' | undefined;
    const late = queue
      .serial(async () => {
        await held;
        try {
          queue.assertTurn();
          stored = 'stored';
        } catch {
          stored = 'refused';
        }
      })
      .catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(await late).toBeInstanceOf(Error);
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(stored).toBe('refused');
    await expect(queue.serial(async () => queue.assertTurn())).resolves.toBeUndefined();
    expect(() => queue.assertTurn()).toThrow();
  });
});
