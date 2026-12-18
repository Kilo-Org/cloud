import { describe, expect, it } from 'bun:test';
import { createStepBudget } from './step-budget.js';

function clock() {
  let time = 0;
  return { now: () => time, advance: (ms: number) => void (time += ms) };
}

describe('createStepBudget', () => {
  it('gives the next operation what the earlier ones left', async () => {
    const time = clock();
    const budget = createStepBudget(600, time.now);
    const seen: number[] = [];

    await budget.spend(async remainingMs => {
      seen.push(remainingMs);
      time.advance(400);
    });
    await budget.spend(async remainingMs => {
      seen.push(remainingMs);
      time.advance(100);
    });
    await budget.spend(async remainingMs => {
      seen.push(remainingMs);
    });

    expect(seen).toEqual([600, 200, 100]);
  });

  it('deducts the time of an operation that fails', async () => {
    const time = clock();
    const budget = createStepBudget(600, time.now);

    const failed = await budget
      .spend(async () => {
        time.advance(350);
        throw new Error('clone failed');
      })
      .then(
        () => undefined,
        (error: Error) => error.message
      );
    expect(failed).toBe('clone failed');

    expect(await budget.spend(async remainingMs => remainingMs)).toBe(250);
  });

  it('gives zero, never a negative allowance, once it is exhausted', async () => {
    const time = clock();
    const budget = createStepBudget(600, time.now);
    await budget.spend(async () => time.advance(900));

    expect(await budget.spend(async remainingMs => remainingMs)).toBe(0);
  });

  it('returns the result of the operation', async () => {
    expect(await createStepBudget(10).spend(async () => 'done')).toBe('done');
  });

  it('deducts wall-clock busy time when concurrent operations overlap', async () => {
    const time = clock();
    const budget = createStepBudget(600, time.now);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const seen: number[] = [];

    const first = budget.spend(async remainingMs => {
      seen.push(remainingMs);
      await new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
    });
    time.advance(100);
    const second = budget.spend(async remainingMs => {
      seen.push(remainingMs);
      await new Promise<void>(resolve => {
        releaseSecond = resolve;
      });
    });
    time.advance(100);
    releaseFirst();
    await first;
    time.advance(100);
    releaseSecond();
    await second;

    // Both operations overlapped for 200 ms, so total busy wall time is 300 ms,
    // not the 400 ms their durations would sum to.
    expect(seen).toEqual([600, 500]);
    expect(await budget.spend(async remainingMs => remainingMs)).toBe(300);
  });
});
