import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import * as mockReact from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type ProfileCreditsCounterComponent from './ProfileCreditsCounter';

Object.assign(globalThis, { React });

type QueryState = {
  isPending: boolean;
  error: Error | null;
  data?: { totalBalance_mUsd: number };
};

const mockQueryState: QueryState = { isPending: false, error: null, data: undefined };
const mockUseQuery = jest.fn((options: unknown) => {
  void options;
  return mockQueryState;
});
const mockQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['user', 'getCreditSummary', input],
  queryFn: jest.fn(),
}));
const mockCreditBlocksQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['user', 'getCreditBlocks', input],
  queryFn: jest.fn(),
}));

const mockTrpc = {
  user: {
    getCreditSummary: {
      queryOptions: mockQueryOptions,
    },
    getCreditBlocks: {
      queryOptions: mockCreditBlocksQueryOptions,
    },
  },
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => mockUseQuery(options),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@/components/organizations/AnimatedDollars', () => ({
  AnimatedDollars: ({ dollars, className }: { dollars: number; className?: string }) =>
    mockReact.createElement('span', { className, 'data-dollars': String(dollars) }, `$${dollars}`),
}));

let ProfileCreditsCounter: typeof ProfileCreditsCounterComponent;

beforeEach(() => {
  mockQueryState.isPending = false;
  mockQueryState.error = null;
  mockQueryState.data = undefined;
  mockUseQuery.mockClear();
  mockQueryOptions.mockClear();
  mockCreditBlocksQueryOptions.mockClear();
});

describe('ProfileCreditsCounter', () => {
  it('subscribes to the shared personal credit-summary query and renders its balance', async () => {
    ({ default: ProfileCreditsCounter } = await import('./ProfileCreditsCounter'));
    mockQueryState.data = { totalBalance_mUsd: 12_345_678 };

    const markup = renderToStaticMarkup(React.createElement(ProfileCreditsCounter));

    expect(mockQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockQueryOptions).toHaveBeenCalledWith({});
    expect(mockCreditBlocksQueryOptions).not.toHaveBeenCalled();
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockUseQuery.mock.calls[0]?.[0]).toBe(mockQueryOptions.mock.results[0]?.value);
    expect(markup).toContain('data-dollars="12.345678"');
    expect(markup).toContain('tabular-nums');
  });

  it('renders a loading skeleton while pending', async () => {
    ({ default: ProfileCreditsCounter } = await import('./ProfileCreditsCounter'));
    mockQueryState.isPending = true;

    const markup = renderToStaticMarkup(React.createElement(ProfileCreditsCounter));

    expect(markup).toContain('data-testid="profile-credits-loading"');
    expect(markup).toContain('data-slot="skeleton"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-label="Loading credit balance"');
    expect(markup).not.toContain('invisible');
    expect(markup).not.toContain('data-dollars');
  });

  it('renders a visible error fallback when the query fails', async () => {
    ({ default: ProfileCreditsCounter } = await import('./ProfileCreditsCounter'));
    mockQueryState.error = new Error('failed');

    const markup = renderToStaticMarkup(React.createElement(ProfileCreditsCounter));

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('<span aria-hidden="true">—</span>');
    expect(markup).toContain('<span class="sr-only">Credit balance unavailable</span>');
    expect(markup).not.toContain('invisible');
    expect(markup).not.toContain('data-testid="profile-credits-loading"');
    expect(markup).not.toContain('data-dollars');
  });
});
