import { describe, expect, it, vi } from 'vitest';

import { buildPrReviewFileListQueryOptions } from './pr-review-file-list-state';

// The hook module transitively imports react-native (via
// `@/lib/query/infinite-retention` and the viewed-files store) and the real
// tRPC client (via `@/lib/trpc`), which the node vitest pipeline cannot
// transform. The options builder itself is pure, so only the module-load chain
// needs these mocks; no hook is mounted.
vi.mock('@/lib/query/schedule-cache-maintenance', () => ({ scheduleCacheMaintenance: vi.fn() }));

vi.mock('@/lib/trpc', () => ({
  useTRPC: vi.fn(),
}));

vi.mock('@/lib/pr-review/viewed-files', () => ({
  getViewedFiles: vi.fn(),
  toggleViewedFile: vi.fn(),
}));

function createTrpcStub(infiniteQueryOptions: unknown) {
  const stub = {
    githubPrReview: { listFiles: { infiniteQueryOptions } },
    providerReview: { listFiles: { infiniteQueryOptions } },
  };
  return stub as never;
}

describe('buildPrReviewFileListQueryOptions', () => {
  // The literal ceiling, not the constant: this is the documented server page
  // cap (60 pages × 50/page = 3,000 files, the same as the truncation banner).
  // Comparing the builder's output to the same constant it imports could
  // never catch the constant drifting to an unsafe value.
  it('caps retention at the server page ceiling of 60', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildPrReviewFileListQueryOptions(createTrpcStub(infiniteQueryOptions), {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      enabled: true,
    });

    expect(result.maxPages).toBe(60);
  });

  it('withholds the next cursor at the 60-page boundary', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildPrReviewFileListQueryOptions(createTrpcStub(infiniteQueryOptions), {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      enabled: true,
    });

    const getNextPageParam = result.getNextPageParam as (
      lastPage: { nextCursor: string | null },
      allPages: unknown[]
    ) => string | undefined;
    const lastPage = { nextCursor: 'cursor-60' };

    expect(
      getNextPageParam(
        lastPage,
        Array.from({ length: 59 }, () => ({}))
      )
    ).toBe('cursor-60');
    expect(
      getNextPageParam(
        lastPage,
        Array.from({ length: 60 }, () => ({}))
      )
    ).toBeUndefined();
  });

  it('withholds the next provider cursor at the 60-page boundary', () => {
    const infiniteQueryOptions = vi.fn((_input: unknown, options: object) => options);
    const result = buildPrReviewFileListQueryOptions(createTrpcStub(infiniteQueryOptions), {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      enabled: true,
      scope: {
        ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 1 },
        organizationId: null,
      },
    });

    const getNextPageParam = result.getNextPageParam as (
      lastPage: { nextCursor: string | null },
      allPages: unknown[]
    ) => string | undefined;
    const lastPage = { nextCursor: 'cursor-60' };

    expect(
      getNextPageParam(
        lastPage,
        Array.from({ length: 59 }, () => ({}))
      )
    ).toBe('cursor-60');
    expect(
      getNextPageParam(
        lastPage,
        Array.from({ length: 60 }, () => ({}))
      )
    ).toBeUndefined();
  });
});
