import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationWorkOSCard as WorkOSCardComponent } from './OrganizationWorkOSCard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptions = { queryKey: unknown; enabled?: boolean };
type QueryResult = {
  data?: unknown;
  isLoading?: boolean;
  error?: Error | null;
};

let mockOrganization: { plan?: string; sso_domains?: string[] } | undefined;
let mockSSOQuery: QueryResult = {};
const mockQueryOptions: QueryOptions[] = [];

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockQueryOptions.push(options);
    return mockSSOQuery;
  },
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      sso: {
        getConfig: {
          queryOptions: (input: { organizationId: string }, options?: { enabled?: boolean }) => ({
            queryKey: ['organizations.sso.getConfig', input],
            ...options,
          }),
          queryKey: (input: { organizationId: string }) => ['organizations.sso.getConfig', input],
        },
        createConfig: { mutationOptions: () => ({}) },
        deleteConfig: { mutationOptions: () => ({}) },
      },
      withMembers: {
        queryKey: (input: { organizationId: string }) => ['organizations.withMembers', input],
      },
    },
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({ data: mockOrganization, isLoading: false }),
  useAddOrganizationSsoDomain: () => ({ mutate: jest.fn(), isPending: false }),
  useRemoveOrganizationSsoDomain: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock('@/components/ui/confirm', () => ({
  useConfirm: () => jest.fn(),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
  DialogContent: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
  DialogHeader: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
  DialogTitle: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
  DialogFooter: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
  DialogTrigger: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
}));

let WorkOSCard: typeof WorkOSCardComponent;

beforeAll(async () => {
  ({ OrganizationWorkOSCard: WorkOSCard } = await import('./OrganizationWorkOSCard'));
});

function render(props: { initialPlan?: string } = {}) {
  mockQueryOptions.length = 0;
  const html = renderToStaticMarkup(
    createElement(WorkOSCard, { organizationId: 'org-1', ...props })
  );
  return { html, queryOptions: mockQueryOptions[0] };
}

describe('OrganizationWorkOSCard', () => {
  it('disables the SSO config query while the organization is loading', () => {
    mockOrganization = undefined;
    mockSSOQuery = { data: undefined, isLoading: false, error: null };
    const { html, queryOptions } = render();
    expect(queryOptions?.enabled).toBe(false);
    expect(html).toBe('');
  });

  it.each(['free', 'teams', 'enterprise-trial'])(
    'disables the SSO config query for non-enterprise plan %s',
    plan => {
      mockOrganization = { plan, sso_domains: [] };
      mockSSOQuery = { data: undefined, isLoading: false, error: null };
      const { html, queryOptions } = render();
      expect(queryOptions?.enabled).toBe(false);
      expect(html).toBe('');
    }
  );

  it('enables the SSO config query for enterprise organizations', () => {
    mockOrganization = { plan: 'enterprise', sso_domains: [] };
    mockSSOQuery = { data: undefined, isLoading: true, error: null };
    const { queryOptions } = render();
    expect(queryOptions?.enabled).toBe(true);
  });

  it('enables the SSO config query while loading when initialPlan is enterprise', () => {
    mockOrganization = undefined;
    mockSSOQuery = { data: undefined, isLoading: true, error: null };
    const { queryOptions, html } = render({ initialPlan: 'enterprise' });
    expect(queryOptions?.enabled).toBe(true);
    expect(html).toContain('Loading WorkOS configuration');
  });

  it.each(['free', 'teams', 'enterprise-trial'])(
    'disables the SSO config query while loading with non-enterprise initialPlan %s',
    plan => {
      mockOrganization = undefined;
      mockSSOQuery = { data: undefined, isLoading: false, error: null };
      const { queryOptions, html } = render({ initialPlan: plan });
      expect(queryOptions?.enabled).toBe(false);
      expect(html).toBe('');
    }
  );

  it('lets the loaded organization plan override initialPlan', () => {
    mockOrganization = { plan: 'free', sso_domains: [] };
    mockSSOQuery = { data: undefined, isLoading: false, error: null };
    expect(render({ initialPlan: 'enterprise' }).queryOptions?.enabled).toBe(false);
    expect(render({ initialPlan: 'enterprise' }).html).toBe('');

    mockOrganization = { plan: 'enterprise', sso_domains: [] };
    mockSSOQuery = { data: undefined, isLoading: true, error: null };
    expect(render({ initialPlan: 'free' }).queryOptions?.enabled).toBe(true);
  });

  it('preserves enterprise loading, error, enrolled, and unenrolled states', () => {
    mockOrganization = { plan: 'enterprise', sso_domains: ['acme.com'] };

    mockSSOQuery = { data: undefined, isLoading: true, error: null };
    expect(render().html).toContain('Loading WorkOS configuration');

    mockSSOQuery = { data: undefined, isLoading: false, error: new Error('boom') };
    expect(render().html).toContain('Failed to load WorkOS configuration');

    mockSSOQuery = {
      data: {
        kind: 'configuration',
        workosOrganization: {
          id: 'org_workos',
          name: 'Acme',
          domains: [{ domain: 'acme.com', state: 'verified' }],
        },
        isDomainVerified: true,
        hasConnection: true,
      },
      isLoading: false,
      error: null,
    };
    expect(render().html).toContain('Organization enrolled in WorkOS');
    expect(render().html).toContain('org_workos');

    mockSSOQuery = { data: null, isLoading: false, error: null };
    expect(render().html).toContain('Configure SSO Integration');
  });
});
