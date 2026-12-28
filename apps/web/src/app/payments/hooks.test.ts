import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  ACCOUNT_QUERY_MAX_RETRIES,
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';
import type * as ReactQuery from '@tanstack/react-query';
import type { useStripeSessionStatus as UseStripeSessionStatus } from './hooks';

type QueryOptions = {
  retry?: boolean | number | ((failureCount: number, error: unknown) => boolean);
  retryDelay?: number | ((failureCount: number, error: unknown) => number);
};

const mockUseQuery = jest.fn();
const mockQueryOptions = jest.fn((_input: unknown, options?: QueryOptions) => ({
  queryKey: ['organizations', 'subscription', 'getByStripeSessionId'],
  ...options,
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual<typeof ReactQuery>('@tanstack/react-query'),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      subscription: {
        getByStripeSessionId: { queryOptions: mockQueryOptions },
      },
    },
  }),
}));

function getOptions(): Required<QueryOptions> {
  mockUseQuery.mockReset();
  mockQueryOptions.mockClear();
  useStripeSessionStatus({ organizationId: 'org-1', sessionId: 'cs_test_1' });
  const options = mockQueryOptions.mock.calls[0]?.[1];
  if (!options) throw new Error('query options were not configured');
  return options as Required<QueryOptions>;
}

function retryDecision(options: Required<QueryOptions>, failureCount: number, error: unknown) {
  if (typeof options.retry === 'function') return options.retry(failureCount, error);
  if (typeof options.retry === 'number') return failureCount < options.retry;
  return options.retry === true;
}

function retryDelayFor(options: Required<QueryOptions>, failureCount: number, error: unknown) {
  if (typeof options.retryDelay === 'function') return options.retryDelay(failureCount, error);
  return typeof options.retryDelay === 'number' ? options.retryDelay : 0;
}

function totalAttempts(options: Required<QueryOptions>, error: unknown, maxRetries = 100): number {
  let attempts = 1;
  for (let failureCount = 0; failureCount < maxRetries; failureCount += 1) {
    if (!retryDecision(options, failureCount, error)) break;
    attempts += 1;
  }
  return attempts;
}

function httpError(status: number, retryAfter?: string) {
  return {
    meta: {
      response: {
        status,
        headers: {
          get: (name: string) =>
            retryAfter !== undefined && name.toLowerCase() === 'retry-after' ? retryAfter : null,
        },
      },
    },
  };
}

let useStripeSessionStatus!: typeof UseStripeSessionStatus;

beforeAll(async () => {
  ({ useStripeSessionStatus } = await import('./hooks'));
});

describe('useStripeSessionStatus', () => {
  beforeEach(() => {
    mockUseQuery.mockReset();
    mockQueryOptions.mockClear();
  });

  it('uses the shared bounded transient retry policy', () => {
    const options = getOptions();
    expect(options.retry).toBe(retryTransientAccountQuery);
    expect(options.retryDelay).toBe(accountQueryRetryDelay);
  });

  it.each([
    ['NOT_FOUND', { data: { code: 'NOT_FOUND', httpStatus: 404 } }],
    ['UNAUTHORIZED', { data: { code: 'UNAUTHORIZED', httpStatus: 401 } }],
    ['FORBIDDEN', { data: { code: 'FORBIDDEN', httpStatus: 403 } }],
    ['BAD_REQUEST', { data: { code: 'BAD_REQUEST', httpStatus: 400 } }],
    ['non-retryable', { data: { code: 'INTERNAL_SERVER_ERROR', retryable: false } }],
    ['4xx HTTP response', httpError(404)],
    ['step-up refusal', { data: { code: 'FORBIDDEN', stepUp: { code: 'REAUTH_REQUIRED' } } }],
  ])('fails fast without retrying on %s', (_label, error) => {
    const options = getOptions();
    expect(retryDecision(options, 0, error)).toBe(false);
    expect(totalAttempts(options, error)).toBe(1);
  });

  it.each([
    ['TIMEOUT', { data: { code: 'TIMEOUT' } }],
    ['TOO_MANY_REQUESTS', { data: { code: 'TOO_MANY_REQUESTS' } }],
    ['INTERNAL_SERVER_ERROR', { data: { code: 'INTERNAL_SERVER_ERROR' } }],
    ['BAD_GATEWAY', { data: { code: 'BAD_GATEWAY' } }],
    ['SERVICE_UNAVAILABLE', { data: { code: 'SERVICE_UNAVAILABLE' } }],
    ['GATEWAY_TIMEOUT', { data: { code: 'GATEWAY_TIMEOUT' } }],
    ['HTTP 408', httpError(408)],
    ['HTTP 429', httpError(429)],
    ['HTTP 500', httpError(500)],
    ['transport error', new Error('network connection dropped')],
  ])('retries transient %s failures at most 3 times', (_label, error) => {
    const options = getOptions();
    expect(totalAttempts(options, error)).toBe(ACCOUNT_QUERY_MAX_RETRIES + 1);
    expect(ACCOUNT_QUERY_MAX_RETRIES).toBe(3);
  });

  it('uses capped exponential backoff and honors Retry-After within the cap', () => {
    const options = getOptions();
    const transient = { data: { code: 'TIMEOUT' } };

    expect([0, 1, 2, 3, 4, 10].map(n => retryDelayFor(options, n, transient))).toEqual([
      1000, 2000, 4000, 5000, 5000, 5000,
    ]);

    expect(retryDelayFor(options, 0, { data: { code: 'TIMEOUT', retryAfterSeconds: 3 } })).toBe(
      3000
    );
    expect(retryDelayFor(options, 0, httpError(503, '2'))).toBe(2000);
    expect(retryDelayFor(options, 0, httpError(503, '10'))).toBe(5000);
  });
});
