import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

const USAGE_ID = '11111111-1111-4111-8111-111111111111';

const mockTransaction = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: (...args: unknown[]) => mockTransaction(...args) },
}));

import {
  handleBenchmarkUsageReceipts,
  USAGE_RECEIPTS_AUTH_TIMEOUT_MS,
  USAGE_RECEIPTS_DB_TIMEOUT_MS,
  USAGE_RECEIPTS_DB_STATEMENT_TIMEOUT_MS,
  USAGE_RECEIPTS_RETRY_AFTER_SECONDS,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/benchmark-usage-receipts';

function request(body: unknown) {
  return new Request('https://app.kilo.ai/api/internal/usage/receipts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  mockTransaction.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('usage receipts route phase bounds', () => {
  it('returns a retryable 503 with an auth phase warning when authorization stalls', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const pending = handleBenchmarkUsageReceipts(
      request({ usageIds: [USAGE_ID] }),
      () => Promise.withResolvers<never>().promise
    );
    await jest.advanceTimersByTimeAsync(USAGE_RECEIPTS_AUTH_TIMEOUT_MS);
    const response = await pending;

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe(String(USAGE_RECEIPTS_RETRY_AFTER_SECONDS));
    await expect(response.json()).resolves.toEqual({
      error: 'Usage receipts temporarily unavailable',
    });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
      {
        event: 'usage_receipts_phase_timeout',
        phase: 'auth',
        timeout_ms: USAGE_RECEIPTS_AUTH_TIMEOUT_MS,
        status: 503,
      },
    ]);
  });

  it('returns a retryable 503 with a db phase warning when the transaction stalls', async () => {
    mockTransaction.mockReturnValue(Promise.withResolvers<never>().promise);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const pending = handleBenchmarkUsageReceipts(
      request({ usageIds: [USAGE_ID] }),
      async () => null
    );
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(USAGE_RECEIPTS_DB_TIMEOUT_MS);
    const response = await pending;

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe(String(USAGE_RECEIPTS_RETRY_AFTER_SECONDS));
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
      {
        event: 'usage_receipts_phase_timeout',
        phase: 'db',
        timeout_ms: USAGE_RECEIPTS_DB_TIMEOUT_MS,
        status: 503,
      },
    ]);
  });

  it('bounds the receipts read with a local statement timeout', async () => {
    let executed: unknown;
    const execute = jest.fn(async (query: unknown) => {
      executed = query;
      return { rows: [] };
    });
    mockTransaction.mockImplementation(async callback => {
      const tx = {
        execute,
        select: () => ({ from: () => ({ where: async () => [] }) }),
      };
      return callback(tx as never);
    });

    const response = await handleBenchmarkUsageReceipts(
      request({ usageIds: [USAGE_ID] }),
      async () => null
    );

    expect(response.status).toBe(200);
    expect(new PgDialect().sqlToQuery(executed as never).sql).toBe(
      `SET LOCAL statement_timeout = '${USAGE_RECEIPTS_DB_STATEMENT_TIMEOUT_MS}'`
    );
  });

  it('maps a PostgreSQL statement timeout to the retryable db phase 503', async () => {
    mockTransaction.mockRejectedValue(
      new Error('canceling statement due to statement timeout', { cause: { code: '57014' } })
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await handleBenchmarkUsageReceipts(
      request({ usageIds: [USAGE_ID] }),
      async () => null
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe(String(USAGE_RECEIPTS_RETRY_AFTER_SECONDS));
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
      {
        event: 'usage_receipts_phase_timeout',
        phase: 'db',
        timeout_ms: USAGE_RECEIPTS_DB_STATEMENT_TIMEOUT_MS,
        status: 503,
      },
    ]);
  });
});
