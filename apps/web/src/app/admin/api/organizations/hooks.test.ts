import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CreateOrganizationDialog as CreateOrganizationDialogComponent } from '@/app/admin/components/CreateOrganizationDialog';
import type { CreateDemoOrganizationDialog as CreateDemoOrganizationDialogComponent } from '@/app/admin/components/CreateDemoOrganizationDialog';
import type { OrganizationAdminCreatedBy as OrganizationAdminCreatedByComponent } from '@/app/admin/components/OrganizationAdmin/OrganizationAdminCreatedBy';
import type { OrganizationAdminSalesDemoReset as OrganizationAdminSalesDemoResetComponent } from '@/app/admin/components/OrganizationAdmin/OrganizationAdminSalesDemoReset';
import type * as AdminOrganizationHooks from './hooks';
import type * as OrganizationHooks from '@/app/api/organizations/hooks';
import type { QueryClient as QueryClientClass } from '@tanstack/react-query';

globalThis.React = React;

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const { QueryClient } = jest.requireActual<{ QueryClient: typeof QueryClientClass }>(
  '@tanstack/react-query'
);
const mockQueryClient = new QueryClient({
  defaultOptions: { queries: { gcTime: Infinity } },
});
const mockInvalidateQueries = jest.spyOn(mockQueryClient, 'invalidateQueries');
const mockUseMutation = jest.fn((options: MutationOptions) => options);
const mockUseQuery = jest.fn((_options: unknown) => ({ data: undefined }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => mockUseQuery(options),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const proc = (path: string[]) => ({
    pathKey: () => [path],
    queryKey: (input?: unknown) => queryKey(path, input),
    queryOptions: (input?: unknown, options?: Record<string, unknown>) => ({
      queryKey: queryKey(path, input),
      ...options,
    }),
    mutationOptions: (options: unknown) => options,
  });

  return {
    useTRPC: () => ({
      organizations: {
        pathKey: () => [['organizations']],
        update: proc(['organizations', 'update']),
        withMembers: proc(['organizations', 'withMembers']),
        updateSeatsRequired: proc(['organizations', 'updateSeatsRequired']),
        updatePlan: proc(['organizations', 'updatePlan']),
        admin: {
          list: proc(['organizations', 'admin', 'list']),
          getDetails: proc(['organizations', 'admin', 'getDetails']),
          create: proc(['organizations', 'admin', 'create']),
          delete: proc(['organizations', 'admin', 'delete']),
          addMember: proc(['organizations', 'admin', 'addMember']),
          updateCreatedBy: proc(['organizations', 'admin', 'updateCreatedBy']),
          grantCredit: proc(['organizations', 'admin', 'grantCredit']),
          nullifyCredits: proc(['organizations', 'admin', 'nullifyCredits']),
          creditTransactions: proc(['organizations', 'admin', 'creditTransactions']),
          updateFreeTrialEndAt: proc(['organizations', 'admin', 'updateFreeTrialEndAt']),
          updateSuppressTrialMessaging: proc([
            'organizations',
            'admin',
            'updateSuppressTrialMessaging',
          ]),
          updateKiloEncrypt: proc(['organizations', 'admin', 'updateKiloEncrypt']),
          updateGitHubEgressEnabled: proc(['organizations', 'admin', 'updateGitHubEgressEnabled']),
          updateAllowNonSsoSignInMethods: proc([
            'organizations',
            'admin',
            'updateAllowNonSsoSignInMethods',
          ]),
          setParent: proc(['organizations', 'admin', 'setParent']),
          getHierarchy: proc(['organizations', 'admin', 'getHierarchy']),
          search: proc(['organizations', 'admin', 'search']),
          searchParentMembers: proc(['organizations', 'admin', 'searchParentMembers']),
          bindDirectoryGroup: proc(['organizations', 'admin', 'bindDirectoryGroup']),
          unbindDirectoryGroup: proc(['organizations', 'admin', 'unbindDirectoryGroup']),
        },
      },
      admin: {
        salesDemo: {
          create: proc(['admin', 'salesDemo', 'create']),
          reset: proc(['admin', 'salesDemo', 'reset']),
        },
        ossSponsorship: {
          addExistingOrgToOss: proc(['admin', 'ossSponsorship', 'addExistingOrgToOss']),
          listOssSponsorships: proc(['admin', 'ossSponsorship', 'listOssSponsorships']),
        },
      },
      githubApps: {
        listOrganizationInstallations: proc(['githubApps', 'listOrganizationInstallations']),
      },
      usageAnalytics: { pathKey: () => [['usageAnalytics']] },
    }),
  };
});

jest.mock('@/components/ui/dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
  DialogTrigger: () => null,
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('@/components/ui/input', () => ({ Input: () => null }));
jest.mock('@/components/ui/label', () => ({ Label: () => null }));
jest.mock('@/components/ui/card', () => ({
  Card: () => null,
  CardContent: () => null,
  CardDescription: () => null,
  CardHeader: () => null,
  CardTitle: () => null,
}));
jest.mock('lucide-react', () => ({
  Edit: () => null,
  Loader2: () => null,
  RefreshCcw: () => null,
  Search: () => null,
  User: () => null,
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), message: jest.fn() },
}));
jest.mock('next/link', () => ({ __esModule: true, default: () => null }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/app/admin/api/users/hooks', () => ({
  useSearchUsers: () => ({ data: undefined }),
}));

type AdminOrganizationHooksModule = typeof AdminOrganizationHooks;
type OrganizationHooksModule = typeof OrganizationHooks;

let CreateOrganizationDialog: typeof CreateOrganizationDialogComponent;
let CreateDemoOrganizationDialog: typeof CreateDemoOrganizationDialogComponent;
let OrganizationAdminCreatedBy: typeof OrganizationAdminCreatedByComponent;
let OrganizationAdminSalesDemoReset: typeof OrganizationAdminSalesDemoResetComponent;
let adminHooks: AdminOrganizationHooksModule;
let organizationHooks: OrganizationHooksModule;

beforeAll(async () => {
  ({ CreateOrganizationDialog } = await import('@/app/admin/components/CreateOrganizationDialog'));
  ({ CreateDemoOrganizationDialog } =
    await import('@/app/admin/components/CreateDemoOrganizationDialog'));
  ({ OrganizationAdminCreatedBy } =
    await import('@/app/admin/components/OrganizationAdmin/OrganizationAdminCreatedBy'));
  ({ OrganizationAdminSalesDemoReset } =
    await import('@/app/admin/components/OrganizationAdmin/OrganizationAdminSalesDemoReset'));
  adminHooks = await import('./hooks');
  organizationHooks = await import('@/app/api/organizations/hooks');
});

beforeEach(() => {
  mockQueryClient.clear();
  mockUseMutation.mockClear();
  mockUseQuery.mockClear();
  mockInvalidateQueries.mockClear();
});

function invalidatedKeys(): unknown[][] {
  return mockInvalidateQueries.mock.calls.map(
    (call: unknown[]) => (call[0] as { queryKey: unknown[] }).queryKey
  );
}

function seedQuery(key: readonly unknown[]) {
  mockQueryClient.setQueryData(key, {});
}

function expectQueryInvalidated(key: readonly unknown[]) {
  expect(mockQueryClient.getQueryState(key)?.isInvalidated).toBe(true);
}

function expectQueryNotInvalidated(key: readonly unknown[]) {
  expect(mockQueryClient.getQueryState(key)?.isInvalidated).toBe(false);
}

function expectNoLegacyOrganizationKeys() {
  for (const key of invalidatedKeys()) {
    const path = key[0];
    expect(Array.isArray(path)).toBe(true);
    expect((path as unknown[])[0]).not.toBe('admin-organizations');
    expect((path as unknown[])[0]).not.toBe('admin-organization-details');
    expect((path as unknown[])[0]).not.toBe('organization');
  }
}

function renderComponent(element: React.ReactElement): MutationOptions {
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
  renderToStaticMarkup(element);
  const options = mockUseMutation.mock.calls.at(-1)?.[0];
  if (!options) throw new Error('component registered no mutation');
  return options;
}

function readQueryOptions(useHook: () => unknown): { enabled?: boolean } {
  mockUseQuery.mockClear();
  function Harness() {
    useHook();
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const options = mockUseQuery.mock.calls.at(-1)?.[0] as { enabled?: boolean } | undefined;
  if (!options) throw new Error('hook registered no query');
  return options;
}

function readMutationOptions(useHook: () => unknown): MutationOptions {
  let result: unknown;
  function Harness() {
    result = useHook();
    return null;
  }
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
  renderToStaticMarkup(createElement(Harness));
  if (result === undefined) throw new Error('hook was not invoked');
  return result as MutationOptions;
}

const adminListQueryKey = [
  ['organizations', 'admin', 'list'],
  { input: { page: 1, limit: 25 }, type: 'query' },
];
const organizationMembersQueryKey = [
  ['organizations', 'withMembers'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationGitHubInstallationsQueryKey = [
  ['githubApps', 'listOrganizationInstallations'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const otherOrganizationMembersQueryKey = [
  ['organizations', 'withMembers'],
  { input: { organizationId: 'org-2' }, type: 'query' },
];
const organizationDetailsQueryKey = [
  ['organizations', 'admin', 'getDetails'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationHierarchyQueryKey = [
  ['organizations', 'admin', 'getHierarchy'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationCreditsQueryKey = [
  ['organizations', 'admin', 'creditTransactions'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationScopedQueryKey = [
  ['organizations', 'creditTransactions'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const usageAnalyticsQueryKey = [
  ['usageAnalytics', 'summary'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];

describe('admin organization mutation cache invalidation', () => {
  it('refreshes the canonical admin organization list after creating an organization', () => {
    seedQuery(adminListQueryKey);
    seedQuery(organizationMembersQueryKey);
    const mutation = renderComponent(
      createElement(CreateOrganizationDialog, { open: true, onOpenChange: jest.fn() })
    );

    mutation.onSuccess?.({ organization: { name: 'Acme' } });

    expect(invalidatedKeys()).toContainEqual([['organizations', 'admin', 'list']]);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryNotInvalidated(organizationMembersQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('refreshes the canonical admin organization list after creating a demo organization', () => {
    seedQuery(adminListQueryKey);
    seedQuery(organizationMembersQueryKey);
    const mutation = renderComponent(
      createElement(CreateDemoOrganizationDialog, { open: true, onOpenChange: jest.fn() })
    );

    mutation.onSuccess?.({ organizationName: 'Demo', organizationId: 'org-1' });

    expect(invalidatedKeys()).toContainEqual([['organizations', 'admin', 'list']]);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryNotInvalidated(organizationMembersQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates canonical organization queries after updating created-by', () => {
    seedQuery(organizationMembersQueryKey);
    seedQuery(otherOrganizationMembersQueryKey);
    seedQuery(adminListQueryKey);
    seedQuery(organizationDetailsQueryKey);
    const mutation = renderComponent(
      createElement(OrganizationAdminCreatedBy, { organizationId: 'org-1' })
    );

    mutation.onSuccess?.();

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        [['organizations', 'withMembers'], { input: { organizationId: 'org-1' }, type: 'query' }],
        [['organizations', 'admin', 'list']],
        [
          ['organizations', 'admin', 'getDetails'],
          { input: { organizationId: 'org-1' }, type: 'query' },
        ],
      ])
    );
    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryNotInvalidated(otherOrganizationMembersQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryInvalidated(organizationDetailsQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('relies on canonical organization invalidation after resetting a demo organization', () => {
    seedQuery(organizationScopedQueryKey);
    seedQuery(adminListQueryKey);
    seedQuery(usageAnalyticsQueryKey);
    const mutation = renderComponent(
      createElement(OrganizationAdminSalesDemoReset, { organizationId: 'org-1' })
    );

    mutation.onSuccess?.({ organizationName: 'Demo' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([[['organizations']], [['usageAnalytics']]])
    );
    expectQueryInvalidated(organizationScopedQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryInvalidated(usageAnalyticsQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates canonical member and admin list queries after deleting an organization', () => {
    seedQuery(organizationMembersQueryKey);
    seedQuery(otherOrganizationMembersQueryKey);
    seedQuery(adminListQueryKey);
    const mutation = readMutationOptions(() => adminHooks.useDeleteOrganization());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        [['organizations', 'withMembers'], { input: { organizationId: 'org-1' }, type: 'query' }],
        [['organizations', 'admin', 'list']],
      ])
    );
    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryNotInvalidated(otherOrganizationMembersQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates the canonical organization members query after adding a member', () => {
    seedQuery(organizationMembersQueryKey);
    seedQuery(otherOrganizationMembersQueryKey);
    const mutation = readMutationOptions(() => adminHooks.useAddMember('org-1'));

    mutation.onSuccess?.();

    expect(invalidatedKeys()).toContainEqual([
      ['organizations', 'withMembers'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ]);
    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryNotInvalidated(otherOrganizationMembersQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it.each([
    {
      name: 'grant credit',
      useHook: () => adminHooks.useGrantOrganizationCredit(),
    },
    {
      name: 'nullify credits',
      useHook: () => adminHooks.useNullifyOrganizationCredits(),
    },
  ])('relies on canonical invalidation after $name', ({ useHook }) => {
    seedQuery(organizationScopedQueryKey);
    seedQuery(adminListQueryKey);
    seedQuery(organizationCreditsQueryKey);
    seedQuery(usageAnalyticsQueryKey);
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        [['organizations']],
        [
          ['organizations', 'admin', 'creditTransactions'],
          { input: { organizationId: 'org-1' }, type: 'query' },
        ],
      ])
    );
    expectQueryInvalidated(organizationScopedQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryInvalidated(organizationCreditsQueryKey);
    expectQueryNotInvalidated(usageAnalyticsQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it.each([
    {
      name: 'setting the parent organization',
      useHook: () => adminHooks.useSetParentOrganization('org-1'),
      expectedKey: [
        ['organizations', 'admin', 'getHierarchy'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    },
    {
      name: 'creating an admin organization',
      useHook: () => adminHooks.useCreateAdminOrganization('org-1'),
      expectedKey: [
        ['organizations', 'admin', 'getHierarchy'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    },
    {
      name: 'binding a directory group',
      useHook: () => adminHooks.useBindDirectoryGroup('org-1'),
      expectedKey: [
        ['organizations', 'admin', 'getHierarchy'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ],
    },
  ])('relies on canonical invalidation after $name', ({ useHook, expectedKey }) => {
    seedQuery(organizationScopedQueryKey);
    seedQuery(adminListQueryKey);
    seedQuery(organizationHierarchyQueryKey);
    seedQuery(usageAnalyticsQueryKey);
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(expect.arrayContaining([[['organizations']], expectedKey]));
    expectQueryInvalidated(organizationScopedQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryInvalidated(organizationHierarchyQueryKey);
    expectQueryNotInvalidated(usageAnalyticsQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it.each([
    {
      name: 'updating seats required',
      useHook: () => organizationHooks.useUpdateOrganizationSeatsRequired(),
    },
    { name: 'updating the plan', useHook: () => organizationHooks.useUpdateOrganizationPlan() },
    {
      name: 'updating free trial end',
      useHook: () => organizationHooks.useUpdateOrganizationFreeTrialEndAt(),
    },
    {
      name: 'suppressing trial messaging',
      useHook: () => organizationHooks.useUpdateSuppressTrialMessaging(),
    },
    { name: 'updating Kilo Encrypt', useHook: () => organizationHooks.useUpdateKiloEncrypt() },
    {
      name: 'updating GitHub egress',
      useHook: () => organizationHooks.useUpdateGitHubEgressEnabled(),
    },
    {
      name: 'updating non-SSO sign-in methods',
      useHook: () => organizationHooks.useUpdateAllowNonSsoSignInMethods(),
    },
    {
      name: 'enabling OSS sponsorship',
      useHook: () => organizationHooks.useEnableOssSponsorship(),
    },
  ])('relies on canonical invalidation after $name', ({ useHook }) => {
    seedQuery(organizationScopedQueryKey);
    seedQuery(adminListQueryKey);
    seedQuery(usageAnalyticsQueryKey);
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toContainEqual([['organizations']]);
    expectQueryInvalidated(organizationScopedQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    expectQueryNotInvalidated(usageAnalyticsQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('enables admin organization search by default for non-empty trimmed searches', () => {
    const options = readQueryOptions(() =>
      adminHooks.useSearchAdminOrganizations('  Acme  ', 10, 'org-1')
    );

    expect(options.enabled).toBe(true);
  });

  it('disables admin organization search when explicitly disabled', () => {
    const options = readQueryOptions(() =>
      adminHooks.useSearchAdminOrganizations('Acme', 10, 'org-1', false)
    );

    expect(options.enabled).toBe(false);
  });

  it('disables admin organization search for whitespace-only searches', () => {
    const options = readQueryOptions(() =>
      adminHooks.useSearchAdminOrganizations('   ', 10, 'org-1')
    );

    expect(options.enabled).toBe(false);
  });

  it.each([
    {
      name: 'renaming an organization',
      useHook: () => organizationHooks.useUpdateOrganizationName(),
    },
    {
      name: 'updating GitHub egress',
      useHook: () => organizationHooks.useUpdateGitHubEgressEnabled(),
    },
  ])('refreshes the organization GitHub installation summary after $name', ({ useHook }) => {
    seedQuery(organizationGitHubInstallationsQueryKey);
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toContainEqual([
      ['githubApps', 'listOrganizationInstallations'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ]);
    expectQueryInvalidated(organizationGitHubInstallationsQueryKey);
    expectNoLegacyOrganizationKeys();
  });
});
