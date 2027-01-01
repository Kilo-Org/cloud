import {
  FETCH_SESSION_NOT_FOUND_RETRY_INITIAL_DELAY_MS,
  FETCH_SESSION_NOT_FOUND_RETRY_MAX_DELAY_MS,
  SPAWNED_NOT_FOUND_MAX_ATTEMPTS,
  fetchSessionWithNotFoundRetry,
  readFetchSessionErrorCode,
} from './session-fetch';
import type { KiloSessionId } from './types';

const SESSION_ID = 'ses_test_session_id_0000000001' as KiloSessionId;

function notFoundError(): Error {
  return Object.assign(new Error('Session not found'), { data: { code: 'NOT_FOUND' } });
}

async function collectRetryDelays(randomValue: number, delayMs?: number): Promise<number[]> {
  const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(randomValue);
  const delays: number[] = [];
  try {
    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: async () => {
          throw notFoundError();
        },
        sleep: async ms => {
          delays.push(ms);
        },
        ...(delayMs === undefined ? {} : { delayMs }),
      })
    ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
  } finally {
    randomSpy.mockRestore();
  }
  return delays;
}

describe('readFetchSessionErrorCode', () => {
  it('reads data.code, shape.data.code, and top-level code', () => {
    expect(readFetchSessionErrorCode({ data: { code: 'NOT_FOUND' } })).toBe('NOT_FOUND');
    expect(readFetchSessionErrorCode({ shape: { data: { code: 'FORBIDDEN' } } })).toBe('FORBIDDEN');
    expect(readFetchSessionErrorCode({ code: 'TIMEOUT' })).toBe('TIMEOUT');
    expect(readFetchSessionErrorCode(null)).toBeUndefined();
  });
});

describe('fetchSessionWithNotFoundRetry', () => {
  it('returns on the first successful query without sleeping', async () => {
    const ok = { ok: true };
    const sleep = jest.fn(async () => {});
    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: async () => ok,
        sleep,
      })
    ).resolves.toBe(ok);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('schedules the jittered exponential backoff deterministically at the lower bound', async () => {
    const delays = await collectRetryDelays(0);

    expect(delays).toEqual([125, 250, 500, 625, 625, 625, 625, 625]);
    expect(delays).toHaveLength(SPAWNED_NOT_FOUND_MAX_ATTEMPTS);
    expect(Math.max(...delays)).toBeLessThanOrEqual(FETCH_SESSION_NOT_FOUND_RETRY_MAX_DELAY_MS);
  });

  it('schedules the mid-jitter exponential backoff deterministically', async () => {
    const delays = await collectRetryDelays(0.5);

    expect(delays).toEqual([187, 375, 750, 937, 937, 937, 937, 937]);
    expect(delays.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(8000);
  });

  it('caps each retry at 1250ms and keeps the total retry wait at 8000ms', async () => {
    const delays = await collectRetryDelays(1);

    expect(delays).toEqual([250, 500, 1000, 1250, 1250, 1250, 1250, 1250]);
    expect(delays.reduce((total, ms) => total + ms, 0)).toBe(8000);
  });

  it('keeps the first retry within the jittered 125-250ms range', async () => {
    const randomSpy = jest.spyOn(Math, 'random');
    try {
      const sleep = jest.fn(async (_ms: number) => {});
      const query = jest
        .fn()
        .mockRejectedValueOnce(notFoundError())
        .mockResolvedValueOnce({ ok: true });

      randomSpy.mockReturnValue(0);
      await fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep });
      expect(sleep).toHaveBeenCalledWith(125);

      sleep.mockClear();
      query.mockRejectedValueOnce(notFoundError()).mockResolvedValueOnce({ ok: true });
      randomSpy.mockReturnValue(1);
      await fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep });
      expect(sleep).toHaveBeenCalledWith(250);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('supports options.delayMs as the initial/base delay while keeping the cap', async () => {
    const delays = await collectRetryDelays(1, 100);

    expect(delays[0]).toBe(100);
    expect(delays[1]).toBe(200);
    expect(delays[2]).toBe(400);
    expect(delays[3]).toBe(800);
    expect(delays.slice(4)).toEqual([1250, 1250, 1250, 1250]);
    expect(FETCH_SESSION_NOT_FOUND_RETRY_INITIAL_DELAY_MS).toBe(250);
  });

  it('exhausts 8 retries then rethrows the original error', async () => {
    const error = notFoundError();
    const sleep = jest.fn(async () => {});
    const query = jest.fn(async () => {
      throw error;
    });

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query,
        sleep,
        maxAttempts: SPAWNED_NOT_FOUND_MAX_ATTEMPTS,
      })
    ).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS + 1);
    expect(sleep).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS);
  });

  it('retries top-level and shape.data.code NOT_FOUND errors', async () => {
    const sleep = jest.fn(async () => {});
    const query = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'NOT_FOUND' }))
      .mockRejectedValueOnce(
        Object.assign(new Error('not found'), { shape: { data: { code: 'NOT_FOUND' } } })
      )
      .mockResolvedValueOnce({ ok: true });

    await expect(fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep })).resolves.toEqual({
      ok: true,
    });
    expect(query).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('fails immediately without sleeping on non-NOT_FOUND errors and errors without a code', async () => {
    for (const error of [
      Object.assign(new Error('boom'), { data: { code: 'INTERNAL_SERVER_ERROR' } }),
      new Error('network'),
    ]) {
      const sleep = jest.fn(async () => {});
      const query = jest.fn(async () => {
        throw error;
      });
      // eslint-disable-next-line no-await-in-loop -- each error case runs its own retry loop
      await expect(fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep })).rejects.toBe(error);
      expect(query).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });
});
