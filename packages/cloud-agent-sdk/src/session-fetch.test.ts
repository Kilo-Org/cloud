import {
  FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS,
  SPAWNED_NOT_FOUND_MAX_ATTEMPTS,
  fetchSessionWithNotFoundRetry,
  readFetchSessionErrorCode,
} from './session-fetch';
import type { KiloSessionId } from './types';

const SESSION_ID = 'ses_12345678901234567890123456' as KiloSessionId;

describe('readFetchSessionErrorCode', () => {
  it('prefers data.code, then shape.data.code, then top-level code', () => {
    expect(
      readFetchSessionErrorCode({
        data: { code: 'DATA_CODE' },
        shape: { data: { code: 'SHAPE_DATA_CODE' }, code: 'SHAPE_CODE' },
        code: 'TOP_LEVEL_CODE',
      })
    ).toBe('DATA_CODE');
    expect(
      readFetchSessionErrorCode({
        shape: { data: { code: 'SHAPE_DATA_CODE' }, code: 'SHAPE_CODE' },
        code: 'TOP_LEVEL_CODE',
      })
    ).toBe('SHAPE_DATA_CODE');
    expect(
      readFetchSessionErrorCode({ shape: { code: 'SHAPE_CODE' }, code: 'TOP_LEVEL_CODE' })
    ).toBe('TOP_LEVEL_CODE');
  });

  it('keeps the top-level code fallback for plain errors', () => {
    expect(readFetchSessionErrorCode({ code: 'NOT_FOUND' })).toBe('NOT_FOUND');
    expect(
      readFetchSessionErrorCode(Object.assign(new Error('missing'), { code: 'NOT_FOUND' }))
    ).toBe('NOT_FOUND');
  });

  it('ignores non-string data.code and falls through to shape.data.code', () => {
    expect(
      readFetchSessionErrorCode({
        data: { code: 404 },
        shape: { data: { code: 'SHAPE_DATA_CODE' } },
      })
    ).toBe('SHAPE_DATA_CODE');
  });

  it('reads code when sibling envelope fields are malformed or unknown', () => {
    expect(
      readFetchSessionErrorCode({
        data: { code: 'NOT_FOUND', httpStatus: '404', authRequired: 'yes', future: { x: 1 } },
      })
    ).toBe('NOT_FOUND');
  });

  it('ignores string and numeric JSON-RPC shape.code values', () => {
    expect(readFetchSessionErrorCode({ shape: { code: 'NOT_FOUND' } })).toBeUndefined();
    expect(readFetchSessionErrorCode({ shape: { code: -32000 } })).toBeUndefined();
    expect(readFetchSessionErrorCode({ shape: { code: 404 } })).toBeUndefined();
  });

  it('returns undefined for non-object values and absent codes', () => {
    for (const value of [null, undefined, 'NOT_FOUND', 404]) {
      expect(readFetchSessionErrorCode(value)).toBeUndefined();
    }
  });
});

describe('fetchSessionWithNotFoundRetry', () => {
  it('retries NOT_FOUND at the default cadence until success', async () => {
    const notFound = { shape: { data: { code: 'NOT_FOUND' } } };
    const query = jest
      .fn()
      .mockRejectedValueOnce(notFound)
      .mockRejectedValueOnce(notFound)
      .mockResolvedValueOnce('session');
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep })).resolves.toBe(
      'session'
    );
    expect(query).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS);
  });

  it('stops after the attempt budget', async () => {
    const notFound = { data: { code: 'NOT_FOUND' } };
    const query = jest.fn().mockRejectedValue(notFound);
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep })).rejects.toBe(
      notFound
    );
    expect(query).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS + 1);
    expect(sleep).toHaveBeenCalledTimes(SPAWNED_NOT_FOUND_MAX_ATTEMPTS);
  });

  it('does not retry non-NOT_FOUND errors', async () => {
    const conflict = { shape: { data: { code: 'CONFLICT' } } };
    const query = jest.fn().mockRejectedValue(conflict);
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(fetchSessionWithNotFoundRetry(SESSION_ID, { query, sleep })).rejects.toBe(
      conflict
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
