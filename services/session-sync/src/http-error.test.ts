import { expect, it } from 'vitest';

import { failureResponse, OVERLOADED_RETRY_AFTER_MS, RETRY_AFTER } from './http-error';
import rateLimitPolicyTable from './rate-limit-policies.json';
import { ERROR_STATUS, errorBody, type SyncError } from './protocol';

const RATE_LIMIT_RETRY_AFTER = String(rateLimitPolicyTable.periodSeconds);
const retryable: Array<[SyncError['code'], string]> = [
  ['service_overloaded', '3'],
  ['tenant_unavailable', '60'],
  ['rate_limited', RATE_LIMIT_RETRY_AFTER],
];

it('derives retryable Retry-After values from the canonical definitions', () => {
  expect(RETRY_AFTER).toEqual({
    service_overloaded: '3',
    tenant_unavailable: '60',
    rate_limited: RATE_LIMIT_RETRY_AFTER,
  });
  expect(OVERLOADED_RETRY_AFTER_MS).toBe(3_000);
});

it('builds retryable failures with Retry-After, status, and no-store caching', async () => {
  for (const [code, expected] of retryable) {
    const error: SyncError = {
      code,
      message: 'Synthetic failure',
      details: { retryAt: 123 },
    };
    const response = failureResponse(error);
    expect(response.status).toBe(ERROR_STATUS[code]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('Retry-After')).toBe(expected);
    expect(await response.json()).toEqual(errorBody(error));
  }
});

it('preserves details without adding Retry-After for non-retryable failures', async () => {
  const error: SyncError = { code: 'not_found', message: 'Missing', details: { session: 'x' } };
  const response = failureResponse(error);
  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('Retry-After')).toBeNull();
  expect(await response.json()).toEqual({
    error: { code: 'not_found', message: 'Missing', session: 'x', details: { session: 'x' } },
  });
});
