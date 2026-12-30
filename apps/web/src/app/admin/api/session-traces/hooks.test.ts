import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as SessionTraceHooks from './hooks';

const mockGetContainerMetricsQueryOptions = jest.fn(
  (input: unknown, options?: Record<string, unknown>) => ({
    queryKey: ['admin', 'sessionTraces', 'getContainerMetrics', input],
    queryFn: async () => null,
    ...(options ?? {}),
  })
);
const mockUseQuery = jest.fn((options: Record<string, unknown>) => options);

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      sessionTraces: {
        getContainerMetrics: { queryOptions: mockGetContainerMetricsQueryOptions },
      },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => mockUseQuery(options),
}));

const SESSION_ID = '00000000-0000-4000-8000-000000000001';

describe('useAdminSessionContainerTelemetry', () => {
  let useAdminSessionContainerTelemetry: typeof SessionTraceHooks.useAdminSessionContainerTelemetry;

  beforeAll(async () => {
    ({ useAdminSessionContainerTelemetry } = await import('./hooks'));
  });

  beforeEach(() => {
    mockGetContainerMetricsQueryOptions.mockClear();
    mockUseQuery.mockClear();
  });

  it('skips batching while preserving query defaults when enabled', () => {
    useAdminSessionContainerTelemetry(SESSION_ID, true);

    expect(mockGetContainerMetricsQueryOptions).toHaveBeenCalledWith(
      { session_id: SESSION_ID },
      { trpc: { context: { skipBatch: true } } }
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        staleTime: 5 * 60 * 1000,
        refetchOnWindowFocus: false,
      })
    );
  });

  it('stays disabled for a missing session or without permission', () => {
    useAdminSessionContainerTelemetry(null, true);
    useAdminSessionContainerTelemetry(SESSION_ID, false);

    expect(mockGetContainerMetricsQueryOptions).toHaveBeenNthCalledWith(
      1,
      { session_id: '' },
      { trpc: { context: { skipBatch: true } } }
    );
    expect(mockGetContainerMetricsQueryOptions).toHaveBeenNthCalledWith(
      2,
      { session_id: SESSION_ID },
      { trpc: { context: { skipBatch: true } } }
    );
    expect(mockUseQuery.mock.calls.map(([options]) => options.enabled)).toEqual([false, false]);
  });
});
