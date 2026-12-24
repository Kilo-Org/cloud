import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueryClient as QueryClientClass } from '@tanstack/react-query';
import { MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS } from '@kilocode/db/schema-types';
import type { useUpdateOrganizationBrowserControl as UseUpdateOrganizationBrowserControl } from '@/app/api/organizations/hooks';
import type { browserControlCardValues as BrowserControlCardValues } from './OrganizationBrowserControlCard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const { QueryClient } = jest.requireActual<{ QueryClient: typeof QueryClientClass }>(
  '@tanstack/react-query'
);
const mockQueryClient = new QueryClient();
const mockInvalidateQueries = jest.spyOn(mockQueryClient, 'invalidateQueries');
const mockUseMutation = jest.fn((options: MutationOptions) => options);

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const proc = (path: string[]) => ({
    pathKey: () => [path],
    queryKey: (input?: unknown) => queryKey(path, input),
    queryOptions: (input?: unknown) => ({ queryKey: queryKey(path, input) }),
    mutationOptions: (options: unknown) => options,
  });

  return {
    useTRPC: () => ({
      organizations: {
        pathKey: () => [['organizations']],
        withMembers: proc(['organizations', 'withMembers']),
        settings: {
          updateBrowserControl: proc(['organizations', 'settings', 'updateBrowserControl']),
        },
      },
    }),
  };
});

let useUpdateOrganizationBrowserControl: typeof UseUpdateOrganizationBrowserControl;
let browserControlCardValues: typeof BrowserControlCardValues;

beforeAll(async () => {
  ({ useUpdateOrganizationBrowserControl } = await import('@/app/api/organizations/hooks'));
  ({ browserControlCardValues } = await import('./OrganizationBrowserControlCard'));
});

beforeEach(() => {
  mockQueryClient.clear();
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
});

function readBrowserControlMutation(): MutationOptions {
  let result: unknown;
  function Harness() {
    result = useUpdateOrganizationBrowserControl();
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness));
  if (result === undefined) throw new Error('hook was not invoked');
  return result as MutationOptions;
}

const organizationKey = (organizationId: string) => [
  ['organizations', 'withMembers'],
  { input: { organizationId }, type: 'query' },
];

describe('useUpdateOrganizationBrowserControl', () => {
  test('patches only the target organization cache entry without invalidating queries', () => {
    const key = organizationKey('00000000-0000-4000-8000-000000000001');
    const otherKey = organizationKey('00000000-0000-4000-8000-000000000002');
    const organization = {
      id: '00000000-0000-4000-8000-000000000001',
      settings: { localSessionSync: true },
      members: [],
    };
    const otherOrganization = {
      id: '00000000-0000-4000-8000-000000000002',
      settings: { localSessionSync: false },
      members: [],
    };
    mockQueryClient.setQueryData(key, organization);
    mockQueryClient.setQueryData(otherKey, otherOrganization);

    const mutation = readBrowserControlMutation();
    mutation.onSuccess?.(
      { browserControl: 'off', browserAllowedOrigins: ['https://example.com'] },
      { organizationId: organization.id }
    );

    expect(mockQueryClient.getQueryData(key)).toEqual({
      ...organization,
      settings: {
        ...organization.settings,
        browserControl: 'off',
        browserAllowedOrigins: ['https://example.com'],
      },
    });
    expect(mockQueryClient.getQueryData(otherKey)).toEqual(otherOrganization);
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });

  test('does not create a cache entry when the organization query is absent', () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    const key = organizationKey(organizationId);

    const mutation = readBrowserControlMutation();
    mutation.onSuccess?.(
      { browserControl: 'playwright_only', browserAllowedOrigins: [] },
      { organizationId }
    );

    expect(mockQueryClient.getQueryData(key)).toBeUndefined();
    expect(mockQueryClient.getQueryCache().find({ queryKey: key })).toBeUndefined();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });
});

describe('browserControlCardValues', () => {
  test('shows the organization default when no policy is stored', () => {
    expect(browserControlCardValues(undefined)).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
    expect(browserControlCardValues({})).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
  });

  test('shows the stored policy clients enforce', () => {
    expect(
      browserControlCardValues({
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com'],
      })
    ).toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
      controlUnreadable: false,
    });
  });

  test('shows Off and flags the stored value when the stored mode is unreadable', () => {
    expect(browserControlCardValues({ browserControl: 'ask' })).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
      controlUnreadable: true,
    });
  });

  test('shows only the origins clients accept', () => {
    expect(
      browserControlCardValues({
        browserControl: 'allow',
        browserAllowedOrigins: ['https://example.com/checkout', 'https://ok.example'],
      })
    ).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: ['https://ok.example'],
      controlUnreadable: false,
    });
  });

  test('caps a stored origin list at what a save accepts', () => {
    const stored = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS + 3 },
      (_, index) => `https://site-${index}.example`
    );

    const values = browserControlCardValues({
      browserControl: 'allow',
      browserAllowedOrigins: stored,
    });

    expect(values.browserAllowedOrigins).toHaveLength(MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS);
    expect(values.controlUnreadable).toBe(false);
  });
});
