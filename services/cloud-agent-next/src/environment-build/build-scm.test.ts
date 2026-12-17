import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuildInactiveError } from './builder-errors.js';
import { createAdmissionQueue, createBuildScm, type BuildScmCell } from './build-scm.js';
import type { BuildScmGrant } from './scm-credentials.js';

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

describe('build repository authority', () => {
  function target(initial: BuildScmCell) {
    let cell = initial;
    return {
      issue: {} as never,
      assertActive: () => {},
      read: () => cell,
      write: (value: BuildScmGrant | 'retired') => {
        cell = value;
      },
      cell: () => cell,
    };
  }
  const scm = createBuildScm({ env: {}, transaction: write => write(), now: Date.now });

  it.each([undefined, 'pending'] as const)(
    'refuses to retire a grant that was never issued (%s)',
    initial => {
      const build = target(initial);
      expect(() => scm.retire(build)).toThrow(BuildInactiveError);
      expect(build.cell()).toBe(initial);
    }
  );

  it('stores a renewal only from a current admission', async () => {
    const build = target({} as BuildScmGrant);
    const renewed = { renewed: true } as unknown as BuildScmGrant;
    expect(() => scm.persist(build, renewed)).toThrow();
    await scm.serial(async () => {
      await Promise.resolve();
      scm.persist(build, renewed);
    });
    expect(build.cell()).toBe(renewed);
  });

  it('retires an issued grant once and stays retired', () => {
    const build = target({} as BuildScmGrant);
    scm.retire(build);
    scm.retire(build);
    expect(build.cell()).toBe('retired');
  });
});
