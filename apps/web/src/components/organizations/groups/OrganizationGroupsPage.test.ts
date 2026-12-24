import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationGroupsPage as OrganizationGroupsPageComponent } from './OrganizationGroupsPage';

type QueryOptions = {
  __name: string;
  enabled?: boolean;
};

const mockQueries: QueryOptions[] = [];
const mockMutationOptions: Array<Record<string, unknown>> = [];
const mockInvalidateQueries = jest.fn();
const mockUseOrganizationWithMembers = jest.fn();
let mockOrganizationQueryData: { plan?: string } | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockQueries.push(options);
    if (options.__name === 'groups.list') {
      return { isLoading: false, data: { access: 'member', groups: [] } };
    }
    return { data: undefined };
  },
  useMutation: (options: Record<string, unknown>) => {
    mockMutationOptions.push(options);
    return { mutate: jest.fn(), isPending: false };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        list: {
          queryOptions: () => ({ __name: 'groups.list' }),
        },
        getPolicySettings: {
          queryOptions: () => ({ __name: 'groups.getPolicySettings' }),
        },
        adminPermissionPolicy: {
          list: {
            queryOptions: () => ({ __name: 'groups.adminPermissionPolicy.list' }),
          },
          delete: {
            mutationOptions: (options: Record<string, unknown>) => ({
              kind: 'adminPermissionPolicy.delete',
              ...options,
            }),
          },
        },
        delete: {
          mutationOptions: (options: Record<string, unknown>) => ({
            kind: 'groups.delete',
            ...options,
          }),
        },
        pathKey: () => ['organizations', 'groups'],
      },
    },
    models: {
      selectorList: { pathKey: () => ['model-selector-list'] },
    },
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({
    status: 'authenticated',
    identityPending: false,
    isAdmin: false,
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({ assumedRole: null }),
}));
jest.mock('../OrganizationContextWrapper', () => ({
  useEffectiveOrganizationRole: (role: OrganizationRole) => ({ userRole: role }),
}));
jest.mock('@/components/organizations/OrganizationPageHeader', () => ({
  OrganizationPageHeader: () => null,
}));
jest.mock('@/components/organizations/groups/drawer/OrganizationGroupsDrawerStack', () => ({
  OrganizationGroupsDrawerStackProvider: ({ children }: { children?: React.ReactNode }) => children,
  useOrganizationGroupsDrawerStack: () => ({ open: jest.fn() }),
}));

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationGroupsPage: typeof OrganizationGroupsPageComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationGroupsPage } = await import('./OrganizationGroupsPage'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  mockQueries.length = 0;
  mockMutationOptions.length = 0;
  mockInvalidateQueries.mockReset();
  mockUseOrganizationWithMembers.mockReset();
  mockOrganizationQueryData = undefined;
  mockUseOrganizationWithMembers.mockImplementation(() => ({ data: mockOrganizationQueryData }));
});

function renderGroupsPage(
  role: OrganizationRole = 'owner',
  props: { plan?: 'enterprise' | 'teams' } = {}
) {
  renderToStaticMarkup(
    createElement(OrganizationGroupsPage, {
      organizationId: 'org_123',
      role,
      ...props,
    })
  );
}

function namedPoliciesQuery() {
  const query = mockQueries.find(q => q.__name === 'groups.adminPermissionPolicy.list');
  if (!query) throw new Error('adminPermissionPolicy.list query was not rendered');
  return query;
}

describe('OrganizationGroupsPage server-provided plan', () => {
  it('enables the named-policy query immediately when plan is enterprise', () => {
    renderGroupsPage('owner', { plan: 'enterprise' });

    expect(namedPoliciesQuery().enabled).toBe(true);
    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('does not enable the named-policy query for non-enterprise plans', () => {
    renderGroupsPage('owner', { plan: 'teams' });

    expect(namedPoliciesQuery().enabled).toBe(false);
    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org_123', { enabled: false });
  });

  it('does not enable the named-policy query for roles without settings access', () => {
    renderGroupsPage('member', { plan: 'enterprise' });

    expect(namedPoliciesQuery().enabled).toBe(false);
  });

  it('falls back to organization data when plan is omitted', () => {
    renderGroupsPage('owner');

    expect(namedPoliciesQuery().enabled).toBe(false);
    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org_123', { enabled: true });

    mockQueries.length = 0;
    mockOrganizationQueryData = { plan: 'enterprise' };
    renderGroupsPage('owner');

    expect(namedPoliciesQuery().enabled).toBe(true);
    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org_123', { enabled: true });
  });
});

describe('OrganizationGroupsPage cache invalidation', () => {
  it('invalidates the model selector list after deleting a group', () => {
    renderGroupsPage('owner', { plan: 'enterprise' });
    const mutation = mockMutationOptions.find(option => option.kind === 'groups.delete');
    expect(mutation).toBeDefined();
    if (!mutation) throw new Error('expected groups.delete mutation');
    expect(
      mockMutationOptions.find(option => option.kind === 'adminPermissionPolicy.delete')
    ).toBeDefined();

    (mutation.onSuccess as () => void)();

    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['organizations', 'groups'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['model-selector-list'] });
  });
});
