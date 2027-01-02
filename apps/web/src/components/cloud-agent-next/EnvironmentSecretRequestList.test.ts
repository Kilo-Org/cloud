/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked component is required after the mocks register. */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { SetupRunResponse } from '@/lib/cloud-agent/environment-setup/response';

// Classic JSX runtime resolution for components compiled with Next.js automatic runtime.
(globalThis as { React?: typeof React }).React = React;

type OrganizationsListOptions = {
  enabled?: boolean;
  queryKey?: unknown;
  trpc?: { context?: { skipBatch?: boolean } };
};

let mockOrganizationsData: unknown;
let mockQueryOptions: OrganizationsListOptions | undefined;
const mockUseOrganizationWithMembers = jest.fn();

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      list: {
        queryOptions: (_input: unknown, options?: OrganizationsListOptions) => ({
          queryKey: ['organizations.list'],
          ...options,
        }),
      },
      withMembers: {
        queryOptions: () => {
          throw new Error('organizations.withMembers must not be queried');
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: OrganizationsListOptions) => {
    mockQueryOptions = options;
    return { data: mockOrganizationsData };
  },
}));

const { EnvironmentSecretRequestList } = require('./EnvironmentSecretRequestList') as {
  EnvironmentSecretRequestList: React.ComponentType<{
    run: SetupRunResponse;
    organizationId?: string;
    organizationName?: string;
    skipped: string[];
    onSkippedChange: (keys: string[]) => void;
    disabled: boolean;
  }>;
};

const pendingRequest: SetupRunResponse['secretRequests'][number] = {
  key: 'API_KEY',
  state: 'pending',
  reason: 'Required for setup',
  references: [],
  highPrivilege: false,
  requestedAt: '2026-01-01T00:00:00.000Z',
};

function setupRun(secretRequests: SetupRunResponse['secretRequests']): SetupRunResponse {
  return {
    environmentName: 'Kilo Environment',
    secretRequests,
  } as unknown as SetupRunResponse;
}

function renderList(
  secretRequests: SetupRunResponse['secretRequests'],
  props: { organizationId?: string; organizationName?: string } = {}
) {
  mockQueryOptions = undefined;
  return renderToStaticMarkup(
    React.createElement(EnvironmentSecretRequestList, {
      run: setupRun(secretRequests),
      skipped: [],
      onSkippedChange: () => {},
      disabled: false,
      ...props,
    })
  );
}

beforeEach(() => {
  mockOrganizationsData = undefined;
  mockQueryOptions = undefined;
  mockUseOrganizationWithMembers.mockClear();
});

describe('EnvironmentSecretRequestList organization lookup', () => {
  test('does not query organizations when no secret requests are pending', () => {
    mockOrganizationsData = [
      { organizationId: 'org-1', organizationName: 'Acme', inheritedChildren: [] },
    ];

    const html = renderList([{ ...pendingRequest, state: 'skipped' }], {
      organizationId: 'org-1',
    });

    expect(html).toBe('');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockQueryOptions).toMatchObject({
      queryKey: ['organizations.list'],
      enabled: false,
    });
    expect(mockQueryOptions?.trpc?.context?.skipBatch).not.toBe(true);
  });

  test('disables the organization query and omits the disclosure clause for personal environments', () => {
    const html = renderList([pendingRequest]);

    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockQueryOptions).toMatchObject({
      queryKey: ['organizations.list'],
      enabled: false,
    });
    expect(html).not.toContain('including other members');
    expect(html).toContain('API_KEY');
  });

  test('uses a supplied organization name directly without querying organizations', () => {
    mockOrganizationsData = [
      { organizationId: 'org-1', organizationName: 'Cached Org', inheritedChildren: [] },
    ];

    const html = renderList([pendingRequest], {
      organizationId: 'org-1',
      organizationName: 'Provided Org',
    });

    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockQueryOptions).toMatchObject({
      queryKey: ['organizations.list'],
      enabled: false,
    });
    expect(html).toContain('including other members');
    expect(html).toContain('Provided Org');
    expect(html).not.toContain('Cached Org');
  });

  test('enables the batched organizations list query only when a pending request needs a name', () => {
    mockOrganizationsData = [
      { organizationId: 'org-1', organizationName: 'Direct Org', inheritedChildren: [] },
    ];

    renderList([pendingRequest], { organizationId: 'org-1' });

    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockQueryOptions).toMatchObject({
      queryKey: ['organizations.list'],
      enabled: true,
    });
    expect(mockQueryOptions?.trpc?.context?.skipBatch).not.toBe(true);
  });

  test('resolves direct and inherited child organization names with a fallback while loading', () => {
    mockOrganizationsData = [
      {
        organizationId: 'org-1',
        organizationName: 'Direct Org',
        inheritedChildren: [{ organizationId: 'child-1', organizationName: 'Child Org' }],
      },
    ];

    expect(renderList([pendingRequest], { organizationId: 'org-1' })).toContain('Direct Org');
    expect(renderList([pendingRequest], { organizationId: 'child-1' })).toContain('Child Org');

    mockOrganizationsData = undefined;
    expect(renderList([pendingRequest], { organizationId: 'org-1' })).toContain(
      'this organization'
    );
  });

  test('stops scanning organizations once the matching entry is found', () => {
    const unscanned = new Proxy(
      {},
      {
        get() {
          throw new Error('scanned past the matching organization');
        },
      }
    );
    mockOrganizationsData = [
      {
        organizationId: 'parent-1',
        organizationName: 'Parent Org',
        inheritedChildren: [{ organizationId: 'child-1', organizationName: 'Child Org' }],
      },
      unscanned,
    ];

    const html = renderList([pendingRequest], { organizationId: 'child-1' });

    expect(html).toContain('Child Org');
  });
});
