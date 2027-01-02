import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDOReplayBudget } from './do-replay-budget.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DOReplayBudget', () => {
  it('exposes a finite caller deadline and abort signal for bounded first attempts', () => {
    const controller = new AbortController();
    const deadlineAt = Date.now() + 250;
    const budget = createDOReplayBudget(controller.signal, deadlineAt);
    const unbounded = createDOReplayBudget();

    expect(budget.callerDeadlineAt).toBe(deadlineAt);
    expect(budget.signal).toBe(controller.signal);
    expect(unbounded.callerDeadlineAt).toBe(Infinity);
    expect(unbounded.signal).toBeUndefined();
  });

  it('charges concurrent replays for one shared wall-clock wait', async () => {
    const budget = createDOReplayBudget();
    const rejectedAt = Date.now();
    const first = budget.replay(async () => 'first', rejectedAt);
    const second = budget.replay(async () => 'second', rejectedAt);

    await vi.advanceTimersByTimeAsync(25);
    await expect(first).resolves.toMatchObject({ outcome: 'recovered', value: 'first' });
    await expect(second).resolves.toMatchObject({ outcome: 'recovered', value: 'second' });

    // The shared 25 ms wait leaves 450 ms. A later replay that needs 445 ms of
    // added wait must still be attempted; double-charging the concurrent pair
    // would have left only 425 ms and timed it out without trying the operation.
    const laterOperation = vi.fn(
      () => new Promise<string>(resolve => setTimeout(() => resolve('later'), 420))
    );
    const later = budget.replay(laterOperation, Date.now());
    await vi.advanceTimersByTimeAsync(445);

    await expect(later).resolves.toMatchObject({ outcome: 'recovered', value: 'later' });
    expect(laterOperation).toHaveBeenCalledOnce();
  });

  it('exposes caller cancellation metadata and clears jitter timers on abort', async () => {
    const controller = new AbortController();
    const callerDeadlineAt = Date.now() + 10_000;
    const budget = createDOReplayBudget(controller.signal, callerDeadlineAt);
    expect(budget.signal).toBe(controller.signal);
    expect(budget.callerDeadlineAt).toBe(callerDeadlineAt);

    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const operation = vi.fn(async () => 'never');
    const pending = budget.replay(operation, Date.now());
    // The call scope deadline timer and the jitter timer are both pending.
    expect(vi.getTimerCount()).toBe(2);

    controller.abort();
    // The jitter timer clears synchronously; only the call scope deadline
    // timer remains until its finally block runs.
    expect(vi.getTimerCount()).toBe(1);
    await expect(pending).resolves.toMatchObject({ outcome: 'cancelled', addedWaitMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
    expect(operation).not.toHaveBeenCalled();
    expect(removeListener.mock.calls.length).toBe(addListener.mock.calls.length);
  });

  it('bounds a replay that begins during another replay to the shared deadline', async () => {
    const budget = createDOReplayBudget();
    const startedAt = Date.now();
    const first = budget.replay(() => new Promise<never>(() => {}), startedAt);

    await vi.advanceTimersByTimeAsync(300);
    const second = budget.replay(() => new Promise<never>(() => {}), Date.now());
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });

    await vi.advanceTimersByTimeAsync(174);
    expect(secondSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(second).resolves.toMatchObject({ outcome: 'timed_out', addedWaitMs: 175 });
    await expect(first).resolves.toMatchObject({ outcome: 'timed_out', addedWaitMs: 475 });
  });
});
