import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubRetryForDeadline, withCallScope } from './call-scope.js';
import { isDurableObjectRetryDeadline } from './durable-object-failure.js';

afterEach(() => vi.useRealTimers());

describe('withCallScope', () => {
  it('returns the operation result, including an empty one', async () => {
    await expect(
      withCallScope({ deadlineAt: Date.now() + 1000 }, async () => undefined)
    ).resolves.toBeUndefined();
    await expect(
      withCallScope({ deadlineAt: Date.now() + 1000 }, async () => 'done')
    ).resolves.toBe('done');
  });

  it('hands the operation an unaborted signal', async () => {
    const seen = await withCallScope(
      { deadlineAt: Date.now() + 1000 },
      async signal => signal.aborted
    );
    expect(seen).toBe(false);
  });

  it('rejects a non-finite deadlineAt with a RangeError', async () => {
    await expect(
      withCallScope({ deadlineAt: Number.NaN }, async () => 'result')
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      withCallScope({ deadlineAt: Number.POSITIVE_INFINITY }, async () => 'result')
    ).rejects.toBeInstanceOf(RangeError);
  });

  it('rejects an already-expired deadline without invoking the operation', async () => {
    const operation = vi.fn(async () => 'result');
    const error = await withCallScope({ deadlineAt: Date.now() - 1 }, operation).catch(e => e);

    expect(isDurableObjectRetryDeadline(error)).toBe(true);
    expect((error as Error).name).toBe('TimeoutError');
    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects an in-flight operation when the deadline passes', async () => {
    vi.useFakeTimers();
    const operation = vi.fn(() => Promise.withResolvers<never>().promise);
    const pending = withCallScope({ deadlineAt: Date.now() + 100 }, operation).then(
      () => undefined,
      error => error
    );

    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;

    expect(isDurableObjectRetryDeadline(error)).toBe(true);
    expect(operation).toHaveBeenCalledOnce();
  });

  it('propagates a pre-aborted signal reason without invoking the operation', async () => {
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    controller.abort(reason);
    const operation = vi.fn(async () => 'result');

    await expect(
      withCallScope({ deadlineAt: Date.now() + 1000, signal: controller.signal }, operation)
    ).rejects.toBe(reason);
    expect(operation).not.toHaveBeenCalled();
  });

  it('propagates a mid-flight abort signal reason', async () => {
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const pending = withCallScope(
      { deadlineAt: Date.now() + 1000, signal: controller.signal },
      () => Promise.withResolvers<never>().promise
    );

    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it('propagates an assertCurrent failure before the operation starts', async () => {
    const failure = new Error('superseded');
    const operation = vi.fn(async () => 'result');

    await expect(
      withCallScope(
        {
          deadlineAt: Date.now() + 1000,
          assertCurrent: () => {
            throw failure;
          },
        },
        operation
      )
    ).rejects.toBe(failure);
    expect(operation).not.toHaveBeenCalled();
  });

  it('propagates an assertCurrent failure after the operation settles', async () => {
    const failure = new Error('superseded');
    let calls = 0;
    const error = await withCallScope(
      {
        deadlineAt: Date.now() + 1000,
        assertCurrent: () => {
          calls += 1;
          if (calls === 2) throw failure;
        },
      },
      async () => 'result'
    ).catch(e => e);

    expect(error).toBe(failure);
    expect(calls).toBe(2);
  });

  it('does not retry a retryable operation error', async () => {
    const operation = vi.fn(async () => {
      throw Object.assign(new Error('Durable Object is overloaded.'), { retryable: true });
    });

    await expect(
      withCallScope({ deadlineAt: Date.now() + 1000 }, operation)
    ).rejects.toMatchObject({ retryable: true });
    expect(operation).toHaveBeenCalledOnce();
  });

  it('reports supersession when the operation rejects after assertCurrent turns stale', async () => {
    const stale = new Error('superseded');
    let current = true;
    const operation = vi.fn(async () => {
      current = false;
      throw new Error('operation failed');
    });

    await expect(
      withCallScope(
        {
          deadlineAt: Date.now() + 1000,
          assertCurrent: () => {
            if (!current) throw stale;
          },
        },
        operation
      )
    ).rejects.toBe(stale);
    expect(operation).toHaveBeenCalledOnce();
  });

  it('reports the deadline when the operation rejects after the deadline has passed', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const operation = vi.fn(async () => {
      // Move the wall clock past the deadline without letting the timer run.
      vi.setSystemTime(start + 200);
      throw new Error('operation failed');
    });

    const error = await withCallScope({ deadlineAt: start + 100 }, operation).catch(e => e);

    expect(isDurableObjectRetryDeadline(error)).toBe(true);
    expect(operation).toHaveBeenCalledOnce();
  });

  it('does not collapse a deadline past the 32-bit timer limit into an immediate timeout', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<string>();
    const pending = withCallScope(
      { deadlineAt: Date.now() + 3_000_000_000 },
      () => gate.promise
    );

    await vi.advanceTimersByTimeAsync(1);
    gate.resolve('done');

    await expect(pending).resolves.toBe('done');
  });

  it('re-arms when its timer fires before the deadline', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const gate = Promise.withResolvers<string>();
      const pending = withCallScope({ deadlineAt: Date.now() + 1000 }, () => gate.promise);

      const [callback] = setTimeoutSpy.mock.calls[0] ?? [];
      if (typeof callback !== 'function') throw new Error('Expected a timer callback');
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

      Reflect.apply(callback, undefined, []);

      expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
      gate.resolve('done');
      await expect(pending).resolves.toBe('done');
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe('stubRetryForDeadline', () => {
  const now = 1_000_000;

  it('disables retries when the remaining budget is below the accepted minimum', () => {
    expect(stubRetryForDeadline(now, now)).toEqual({ maxRetries: 0 });
    expect(stubRetryForDeadline(now - 5, now)).toEqual({ maxRetries: 0 });
    expect(stubRetryForDeadline(now + 499, now)).toEqual({ maxRetries: 0 });
  });

  it('returns the remaining whole milliseconds within the accepted range', () => {
    expect(stubRetryForDeadline(now + 500, now)).toEqual({ timeoutMs: 500 });
    expect(stubRetryForDeadline(now + 12345.7, now)).toEqual({ timeoutMs: 12345 });
    expect(stubRetryForDeadline(now + 60_000, now)).toEqual({ timeoutMs: 60_000 });
  });

  it('clamps the timeout at the accepted maximum', () => {
    expect(stubRetryForDeadline(now + 90_000, now)).toEqual({ timeoutMs: 60_000 });
  });

  it('rejects a non-finite deadlineAt', () => {
    expect(() => stubRetryForDeadline(Number.NaN)).toThrow(RangeError);
  });
});
