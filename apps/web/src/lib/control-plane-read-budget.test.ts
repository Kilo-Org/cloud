import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { isControlPlaneReadBudgetExceededError } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { withControlPlaneReadBudget } from './control-plane-read-budget';

/** A read that never settles, so only the budget can end it. */
function stalled<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

const logLines: string[] = [];

beforeEach(() => {
  logLines.length = 0;
  jest.spyOn(console, 'log').mockImplementation((line?: unknown) => {
    logLines.push(String(line));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** The single structured expiry line, parsed. */
function expiryLine(): Record<string, unknown> {
  expect(logLines).toHaveLength(1);
  return JSON.parse(logLines[0]) as Record<string, unknown>;
}

describe('withControlPlaneReadBudget', () => {
  it('answers a mobile caller retryably when its procedure budget is spent', async () => {
    let readCalls = 0;
    const read = async () => {
      readCalls += 1;
      return 'unreachable';
    };

    await expect(
      withControlPlaneReadBudget({
        clock: { controlPlaneStartedAt: performance.now() - 9_900 },
        message: 'too slow',
        read,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'too slow' });

    expect(readCalls).toBe(0);
  });

  it('counts a spent budget in one line naming the phase, the budget and the elapsed time', async () => {
    let caught: unknown;

    try {
      await withControlPlaneReadBudget({
        clock: {
          controlPlaneStartedAt: performance.now() - 9_900,
          trpcPath: 'cliSessionsV2.get',
        },
        message: 'too slow',
        read: async () => 'unreachable',
      });
    } catch (error) {
      caught = error;
    }

    expect(isControlPlaneReadBudgetExceededError(caught)).toBe(true);
    expect(caught).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'too slow' });

    const line = expiryLine();
    expect(line).toMatchObject({
      type: 'control_plane_read_budget_exceeded',
      path: 'cliSessionsV2.get',
      phase: 'before_read',
    });
    expect(line.remainingBudgetMs).toBeLessThanOrEqual(0);
    expect(line.elapsedMs).toBeGreaterThanOrEqual(9_900);
  });

  it('logs the elapsed time at expiry and throws the typed error when the read stalls', async () => {
    jest.useFakeTimers();
    try {
      let readSignal: AbortSignal | undefined;
      const clock = {
        controlPlaneStartedAt: performance.now() - 7_000,
        trpcPath: 'cliSessionsV2.get',
      };

      let caught: unknown;
      const settled = withControlPlaneReadBudget({
        clock,
        message: 'too slow',
        read: signal => {
          readSignal = signal;
          return stalled<string>();
        },
      }).catch(error => {
        caught = error;
      });

      // The read is granted 1 000 ms (10 000 - 7 000 elapsed - 2 000 slack).
      // Advance past it so the line records the time at expiry, not at start.
      await jest.advanceTimersByTimeAsync(1_000);
      await settled;

      expect(isControlPlaneReadBudgetExceededError(caught)).toBe(true);
      expect(caught).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'too slow' });
      expect(readSignal?.aborted).toBe(true);

      const line = expiryLine();
      expect(line).toMatchObject({
        type: 'control_plane_read_budget_exceeded',
        path: 'cliSessionsV2.get',
        phase: 'during_read',
        remainingBudgetMs: 1_000,
        elapsedMs: 8_000,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds a caller with no mobile budget when a fallback timeout is set', async () => {
    jest.useFakeTimers();
    try {
      let readSignal: AbortSignal | undefined;
      let caught: unknown;
      const settled = withControlPlaneReadBudget({
        clock: { trpcPath: 'githubPrReview.listReviewThreads' },
        message: 'too slow',
        fallbackTimeoutMs: 500,
        read: signal => {
          readSignal = signal;
          return stalled<string>();
        },
      }).catch(error => {
        caught = error;
      });

      await jest.advanceTimersByTimeAsync(500);
      await settled;

      expect(isControlPlaneReadBudgetExceededError(caught)).toBe(true);
      expect(caught).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'too slow' });
      expect(readSignal?.aborted).toBe(true);

      const line = expiryLine();
      expect(line).toMatchObject({
        type: 'control_plane_read_budget_exceeded',
        path: 'githubPrReview.listReviewThreads',
        phase: 'during_read',
        remainingBudgetMs: 500,
      });
      expect(line.elapsedMs).toBeGreaterThanOrEqual(500);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves a caller with no mobile budget unbounded', async () => {
    await expect(
      withControlPlaneReadBudget({
        clock: {},
        message: 'too slow',
        read: async signal => (signal.aborted ? 'aborted' : 'answer'),
      })
    ).resolves.toBe('answer');

    expect(logLines).toHaveLength(0);
  });

  it('keeps a read failure that is not the deadline unchanged', async () => {
    const failure = new TRPCError({ code: 'NOT_FOUND', message: 'gone' });

    await expect(
      withControlPlaneReadBudget({
        clock: { controlPlaneStartedAt: performance.now() },
        message: 'too slow',
        read: async () => {
          throw failure;
        },
      })
    ).rejects.toBe(failure);

    expect(logLines).toHaveLength(0);
  });
});
