import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationCreditActivity as OrganizationCreditActivityComponent } from './OrganizationCreditActivity';

type QueryResult = {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => void;
};

let mockQueryResult: QueryResult;
let capturedQueryInput: unknown;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      creditTransactionsPage: {
        queryOptions: (input: unknown) => {
          capturedQueryInput = input;
          return { queryKey: ['creditTransactionsPage', input] };
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryResult,
}));

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationCreditActivity: typeof OrganizationCreditActivityComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationCreditActivity } = await import('./OrganizationCreditActivity'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  capturedQueryInput = undefined;
  mockQueryResult = {
    data: { entries: [], nextCursor: null, hasMore: false, summary: {} },
    isPending: false,
    isError: false,
    error: undefined,
    refetch: jest.fn(),
  };
});

function renderActivity(): string {
  return renderToStaticMarkup(
    createElement(OrganizationCreditActivity, { organizationId: 'org_1' })
  );
}

const entries = [
  {
    id: 'txn-1',
    created_at: '2026-05-01T00:00:00.000Z',
    description: 'Kilo Pass organization base issuance',
    credit_category: 'kpo:base:test',
    amount_microdollars: 5_000_000,
    expiry_date: null,
  },
  {
    id: 'txn-2',
    created_at: '2026-05-02T00:00:00.000Z',
    description: 'Usage adjustment',
    credit_category: null,
    amount_microdollars: -1_250_000,
    expiry_date: '2026-06-01T00:00:00.000Z',
  },
];

describe('OrganizationCreditActivity', () => {
  it('renders credit activity rows with date, description, signed amount, expiry, and paging', () => {
    mockQueryResult.data = { entries, nextCursor: 'cursor-next', hasMore: true, summary: {} };
    const html = renderActivity();

    expect(capturedQueryInput).toEqual({ organizationId: 'org_1', includeSummary: false });
    expect(html).toContain('Credit activity');
    expect(html).toContain('Kilo Pass organization base issuance');
    expect(html).toContain('+$5.00');
    expect(html).toContain('Does not expire');
    expect(html).toContain('Usage adjustment');
    expect(html).toContain('-$1.25');
    expect(html).toContain('Jun 1, 2026');
    expect(html).toContain('Previous');
    expect(html).toContain('Next');
  });

  it('renders the loading state', () => {
    mockQueryResult = {
      data: undefined,
      isPending: true,
      isError: false,
      error: undefined,
      refetch: jest.fn(),
    };
    const html = renderActivity();

    expect(html).toContain('Loading credit activity...');
    expect(html).not.toContain('No credit activity yet.');
  });

  it('renders the empty state', () => {
    const html = renderActivity();

    expect(html).toContain('No credit activity yet.');
    expect(html).not.toContain('Previous');
  });

  it('renders a retryable error with a retry action', () => {
    const refetch = jest.fn();
    mockQueryResult = {
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error('Service unavailable'),
      refetch,
    };
    const html = renderActivity();

    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load credit activity.');
    expect(html).toContain('Try again');
  });

  it('renders a non-retryable error without a retry action', () => {
    mockQueryResult = {
      data: undefined,
      isPending: false,
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
      refetch: jest.fn(),
    };
    const html = renderActivity();

    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load credit activity.');
    expect(html).not.toContain('Try again');
  });
});
