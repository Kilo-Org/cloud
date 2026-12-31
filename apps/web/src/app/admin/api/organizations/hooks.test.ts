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
        list: proc(['organizations', 'list']),
        listSidebar: proc(['organizations', 'listSidebar']),
        update: proc(['organizations', 'update']),
        withMembers: proc(['organizations', 'withMembers']),
        getSummary: proc(['organizations', 'getSummary']),
        getPaymentSummary: proc(['organizations', 'getPaymentSummary']),
        members: {
          listPublic: proc(['organizations', 'members', 'listPublic']),
        },
        updateSeatsRequired: proc(['organizations', 'updateSeatsRequired']),
        updatePlan: proc(['organizations', 'updatePlan']),
        trialStatus: proc(['organizations', 'trialStatus']),
        creditTransactions: proc(['organizations', 'creditTransactions']),
        getExpiringCredits: proc(['organizations', 'getExpiringCredits']),
        getCreditBlocks: proc(['organizations', 'getCreditBlocks']),
        admin: {
          list: proc(['organizations', 'admin', 'list']),
          getDetails: proc(['organizations', 'admin', 'getDetails']),
          getKiloPassSummary: proc(['organizations', 'admin', 'getKiloPassSummary']),
          nextCreditExpiration: proc(['organizations', 'admin', 'nextCreditExpiration']),
          create: proc(['organizations', 'admin', 'create']),
          delete: proc(['organizations', 'admin', 'delete']),
          addMember: proc(['organizations', 'admin', 'addMember']),
          updateCreatedBy: proc(['organizations', 'admin', 'updateCreatedBy']),
          grantCredit: proc(['organizations', 'admin', 'grantCredit']),
          updateCreditExpiry: proc(['organizations', 'admin', 'updateCreditExpiry']),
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

function expectNoRootOrganizationInvalidation() {
  expect(invalidatedKeys()).not.toContainEqual([['organizations']]);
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
const organizationSummaryQueryKey = [
  ['organizations', 'getSummary'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationPaymentSummaryQueryKey = [
  ['organizations', 'getPaymentSummary'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const otherOrganizationSummaryQueryKey = [
  ['organizations', 'getSummary'],
  { input: { organizationId: 'org-2' }, type: 'query' },
];
const otherOrganizationPaymentSummaryQueryKey = [
  ['organizations', 'getPaymentSummary'],
  { input: { organizationId: 'org-2' }, type: 'query' },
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
const organizationTrialStatusQueryKey = [
  ['organizations', 'trialStatus'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationSeatsQueryKey = [
  ['organizations', 'seats'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationUsageStatsQueryKey = [
  ['organizations', 'usageStats'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationNextCreditExpirationQueryKey = [
  ['organizations', 'admin', 'nextCreditExpiration'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationExpiringCreditsQueryKey = [
  ['organizations', 'getExpiringCredits'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationCreditBlocksQueryKey = [
  ['organizations', 'getCreditBlocks'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationKiloPassSummaryQueryKey = [
  ['organizations', 'admin', 'getKiloPassSummary'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const otherOrganizationDetailsQueryKey = [
  ['organizations', 'admin', 'getDetails'],
  { input: { organizationId: 'org-2' }, type: 'query' },
];
const otherOrganizationTrialStatusQueryKey = [
  ['organizations', 'trialStatus'],
  { input: { organizationId: 'org-2' }, type: 'query' },
];
const otherOrganizationHierarchyQueryKey = [
  ['organizations', 'admin', 'getHierarchy'],
  { input: { organizationId: 'org-2' }, type: 'query' },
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

  it('invalidates member, summary, and admin list queries after deleting an organization', () => {
    seedQuery(organizationMembersQueryKey);
    seedQuery(otherOrganizationMembersQueryKey);
    seedQuery(adminListQueryKey);
    seedQuery(organizationSummaryQueryKey);
    seedQuery(organizationPaymentSummaryQueryKey);
    seedQuery(otherOrganizationSummaryQueryKey);
    seedQuery(otherOrganizationPaymentSummaryQueryKey);
    const mutation = readMutationOptions(() => adminHooks.useDeleteOrganization());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        [['organizations', 'withMembers'], { input: { organizationId: 'org-1' }, type: 'query' }],
        [['organizations', 'getSummary'], { input: { organizationId: 'org-1' }, type: 'query' }],
        [
          ['organizations', 'getPaymentSummary'],
          { input: { organizationId: 'org-1' }, type: 'query' },
        ],
        [['organizations', 'admin', 'list']],
      ])
    );
    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryInvalidated(organizationSummaryQueryKey);
    expectQueryInvalidated(organizationPaymentSummaryQueryKey);
    expectQueryNotInvalidated(otherOrganizationMembersQueryKey);
    expectQueryNotInvalidated(otherOrganizationSummaryQueryKey);
    expectQueryNotInvalidated(otherOrganizationPaymentSummaryQueryKey);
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
  ])(
    'invalidates only the target organization credit and balance queries after $name',
    ({ useHook }) => {
      const seededKeys = [
        organizationMembersQueryKey,
        otherOrganizationMembersQueryKey,
        organizationSummaryQueryKey,
        organizationPaymentSummaryQueryKey,
        otherOrganizationSummaryQueryKey,
        otherOrganizationPaymentSummaryQueryKey,
        organizationDetailsQueryKey,
        otherOrganizationDetailsQueryKey,
        adminListQueryKey,
        organizationCreditsQueryKey,
        organizationNextCreditExpirationQueryKey,
        organizationExpiringCreditsQueryKey,
        organizationCreditBlocksQueryKey,
        organizationScopedQueryKey,
        organizationTrialStatusQueryKey,
        organizationSeatsQueryKey,
        organizationUsageStatsQueryKey,
        organizationHierarchyQueryKey,
        usageAnalyticsQueryKey,
      ];
      for (const key of seededKeys) seedQuery(key);
      const mutation = readMutationOptions(useHook);

      mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

      for (const key of [
        organizationMembersQueryKey,
        organizationSummaryQueryKey,
        organizationPaymentSummaryQueryKey,
        organizationDetailsQueryKey,
        adminListQueryKey,
        organizationCreditsQueryKey,
        organizationNextCreditExpirationQueryKey,
        organizationExpiringCreditsQueryKey,
        organizationCreditBlocksQueryKey,
        organizationScopedQueryKey,
      ]) {
        expectQueryInvalidated(key);
      }
      for (const key of [
        otherOrganizationMembersQueryKey,
        otherOrganizationSummaryQueryKey,
        otherOrganizationPaymentSummaryQueryKey,
        otherOrganizationDetailsQueryKey,
        organizationTrialStatusQueryKey,
        organizationSeatsQueryKey,
        organizationUsageStatsQueryKey,
        organizationHierarchyQueryKey,
        usageAnalyticsQueryKey,
      ]) {
        expectQueryNotInvalidated(key);
      }
      expectNoRootOrganizationInvalidation();
      expectNoLegacyOrganizationKeys();
    }
  );

  it('invalidates hierarchy, membership, trial, Kilo Pass, details, and list queries after setting the parent organization', () => {
    const parentHierarchyQueryKey = [
      ['organizations', 'admin', 'getHierarchy'],
      { input: { organizationId: 'org-parent' }, type: 'query' },
    ];
    const parentMembersQueryKey = [
      ['organizations', 'withMembers'],
      { input: { organizationId: 'org-parent' }, type: 'query' },
    ];
    const seededKeys = [
      organizationHierarchyQueryKey,
      parentHierarchyQueryKey,
      otherOrganizationHierarchyQueryKey,
      organizationMembersQueryKey,
      parentMembersQueryKey,
      otherOrganizationMembersQueryKey,
      organizationTrialStatusQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationKiloPassSummaryQueryKey,
      organizationDetailsQueryKey,
      organizationScopedQueryKey,
      adminListQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(() => adminHooks.useSetParentOrganization('org-parent'));

    mutation.onSuccess?.(undefined, {
      organizationId: 'org-1',
      parentOrganizationId: 'org-parent',
    });

    for (const key of [
      organizationHierarchyQueryKey,
      parentHierarchyQueryKey,
      organizationMembersQueryKey,
      parentMembersQueryKey,
      organizationTrialStatusQueryKey,
      organizationKiloPassSummaryQueryKey,
      organizationDetailsQueryKey,
      adminListQueryKey,
    ]) {
      expectQueryInvalidated(key);
    }
    for (const key of [
      otherOrganizationHierarchyQueryKey,
      otherOrganizationMembersQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationScopedQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates the parent hierarchy, parent membership, and admin list after creating an admin organization', () => {
    const parentMembersQueryKey = [
      ['organizations', 'withMembers'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ];
    const seededKeys = [
      organizationHierarchyQueryKey,
      parentMembersQueryKey,
      otherOrganizationMembersQueryKey,
      organizationScopedQueryKey,
      adminListQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(() => adminHooks.useCreateAdminOrganization('org-1'));

    mutation.onSuccess?.(undefined, { organizationId: 'new-org' });

    expectQueryInvalidated(organizationHierarchyQueryKey);
    expectQueryInvalidated(parentMembersQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    for (const key of [
      otherOrganizationMembersQueryKey,
      organizationScopedQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
    expectNoLegacyOrganizationKeys();
  });

  it.each([
    { name: 'binding', useHook: () => adminHooks.useBindDirectoryGroup('org-1') },
    { name: 'unbinding', useHook: () => adminHooks.useUnbindDirectoryGroup('org-1') },
  ])(
    'invalidates hierarchy, child membership, child details, and admin list after $name a directory group',
    ({ useHook }) => {
      const seededKeys = [
        organizationHierarchyQueryKey,
        organizationMembersQueryKey,
        otherOrganizationMembersQueryKey,
        organizationDetailsQueryKey,
        otherOrganizationDetailsQueryKey,
        organizationScopedQueryKey,
        organizationTrialStatusQueryKey,
        adminListQueryKey,
        usageAnalyticsQueryKey,
      ];
      for (const key of seededKeys) seedQuery(key);
      const mutation = readMutationOptions(useHook);

      mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

      for (const key of [
        organizationHierarchyQueryKey,
        organizationMembersQueryKey,
        organizationDetailsQueryKey,
        adminListQueryKey,
      ]) {
        expectQueryInvalidated(key);
      }
      for (const key of [
        otherOrganizationMembersQueryKey,
        otherOrganizationDetailsQueryKey,
        organizationScopedQueryKey,
        organizationTrialStatusQueryKey,
        usageAnalyticsQueryKey,
      ]) {
        expectQueryNotInvalidated(key);
      }
      expect(
        invalidatedKeys().filter(
          key => JSON.stringify(key) === JSON.stringify(organizationHierarchyQueryKey)
        )
      ).toHaveLength(1);
      expectNoRootOrganizationInvalidation();
      expectNoLegacyOrganizationKeys();
    }
  );

  it.each([
    { name: 'binding', useHook: () => adminHooks.useBindDirectoryGroup('org-1') },
    { name: 'unbinding', useHook: () => adminHooks.useUnbindDirectoryGroup('org-1') },
  ])(
    'invalidates both hierarchy caches and only child membership/details after $name a directory group for a distinct child organization',
    ({ useHook }) => {
      const seededKeys = [
        organizationHierarchyQueryKey,
        otherOrganizationHierarchyQueryKey,
        organizationMembersQueryKey,
        otherOrganizationMembersQueryKey,
        organizationDetailsQueryKey,
        otherOrganizationDetailsQueryKey,
        organizationScopedQueryKey,
        organizationTrialStatusQueryKey,
        otherOrganizationTrialStatusQueryKey,
        adminListQueryKey,
        usageAnalyticsQueryKey,
      ];
      for (const key of seededKeys) seedQuery(key);
      const mutation = readMutationOptions(useHook);

      mutation.onSuccess?.(undefined, { organizationId: 'org-2' });

      for (const key of [
        organizationHierarchyQueryKey,
        otherOrganizationHierarchyQueryKey,
        otherOrganizationMembersQueryKey,
        otherOrganizationDetailsQueryKey,
        adminListQueryKey,
      ]) {
        expectQueryInvalidated(key);
      }
      for (const key of [
        organizationMembersQueryKey,
        organizationDetailsQueryKey,
        organizationScopedQueryKey,
        organizationTrialStatusQueryKey,
        otherOrganizationTrialStatusQueryKey,
        usageAnalyticsQueryKey,
      ]) {
        expectQueryNotInvalidated(key);
      }
      for (const key of [organizationHierarchyQueryKey, otherOrganizationHierarchyQueryKey]) {
        expect(
          invalidatedKeys().filter(
            invalidatedKey => JSON.stringify(invalidatedKey) === JSON.stringify(key)
          )
        ).toHaveLength(1);
      }
      expectNoRootOrganizationInvalidation();
      expectNoLegacyOrganizationKeys();
    }
  );

  it.each([
    {
      name: 'updating Kilo Encrypt',
      useHook: () => organizationHooks.useUpdateKiloEncrypt(),
    },
    {
      name: 'updating non-SSO sign-in methods',
      useHook: () => organizationHooks.useUpdateAllowNonSsoSignInMethods(),
    },
  ])('invalidates only target membership and admin list after $name', ({ useHook }) => {
    const seededKeys = [
      organizationMembersQueryKey,
      otherOrganizationMembersQueryKey,
      adminListQueryKey,
      organizationDetailsQueryKey,
      organizationHierarchyQueryKey,
      organizationTrialStatusQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationScopedQueryKey,
      organizationSeatsQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    for (const key of [
      otherOrganizationMembersQueryKey,
      organizationDetailsQueryKey,
      organizationHierarchyQueryKey,
      organizationTrialStatusQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationScopedQueryKey,
      organizationSeatsQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
    expectNoLegacyOrganizationKeys();
  });

  it.each([
    {
      name: 'updating the plan',
      useHook: () => organizationHooks.useUpdateOrganizationPlan(),
    },
    {
      name: 'updating seats required',
      useHook: () => organizationHooks.useUpdateOrganizationSeatsRequired(),
    },
    {
      name: 'updating free trial end',
      useHook: () => organizationHooks.useUpdateOrganizationFreeTrialEndAt(),
    },
    {
      name: 'suppressing trial messaging',
      useHook: () => organizationHooks.useUpdateSuppressTrialMessaging(),
    },
  ])('invalidates target membership, trial status, and admin list after $name', ({ useHook }) => {
    const seededKeys = [
      organizationMembersQueryKey,
      otherOrganizationMembersQueryKey,
      adminListQueryKey,
      organizationTrialStatusQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationDetailsQueryKey,
      organizationHierarchyQueryKey,
      organizationScopedQueryKey,
      organizationSeatsQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryInvalidated(organizationTrialStatusQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    for (const key of [
      otherOrganizationMembersQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationDetailsQueryKey,
      organizationHierarchyQueryKey,
      organizationScopedQueryKey,
      organizationSeatsQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates membership and admin list after updating GitHub egress', () => {
    const seededKeys = [
      organizationMembersQueryKey,
      otherOrganizationMembersQueryKey,
      organizationGitHubInstallationsQueryKey,
      adminListQueryKey,
      organizationTrialStatusQueryKey,
      organizationScopedQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(() => organizationHooks.useUpdateGitHubEgressEnabled());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expectQueryInvalidated(organizationMembersQueryKey);
    expectQueryInvalidated(organizationGitHubInstallationsQueryKey);
    expectQueryInvalidated(adminListQueryKey);
    for (const key of [
      otherOrganizationMembersQueryKey,
      organizationTrialStatusQueryKey,
      organizationScopedQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates sponsorship, membership, trial, and admin list after enabling OSS sponsorship without an initial grant', () => {
    const ossListQueryKey = [['admin', 'ossSponsorship', 'listOssSponsorships'], { type: 'query' }];
    const seededKeys = [
      ossListQueryKey,
      organizationMembersQueryKey,
      otherOrganizationMembersQueryKey,
      organizationTrialStatusQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationDetailsQueryKey,
      organizationCreditsQueryKey,
      organizationScopedQueryKey,
      adminListQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(() => organizationHooks.useEnableOssSponsorship());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1', addInitialGrant: false });

    for (const key of [
      ossListQueryKey,
      organizationMembersQueryKey,
      organizationTrialStatusQueryKey,
      adminListQueryKey,
    ]) {
      expectQueryInvalidated(key);
    }
    for (const key of [
      otherOrganizationMembersQueryKey,
      otherOrganizationTrialStatusQueryKey,
      organizationDetailsQueryKey,
      organizationCreditsQueryKey,
      organizationScopedQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates credits and details when enabling OSS sponsorship adds an initial grant', () => {
    const ossListQueryKey = [['admin', 'ossSponsorship', 'listOssSponsorships'], { type: 'query' }];
    const seededKeys = [
      ossListQueryKey,
      organizationMembersQueryKey,
      organizationTrialStatusQueryKey,
      organizationDetailsQueryKey,
      organizationCreditsQueryKey,
      organizationNextCreditExpirationQueryKey,
      organizationExpiringCreditsQueryKey,
      organizationCreditBlocksQueryKey,
      organizationScopedQueryKey,
      adminListQueryKey,
      organizationSeatsQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ];
    for (const key of seededKeys) seedQuery(key);
    const mutation = readMutationOptions(() => organizationHooks.useEnableOssSponsorship());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1', addInitialGrant: true });

    for (const key of [
      ossListQueryKey,
      organizationMembersQueryKey,
      organizationTrialStatusQueryKey,
      organizationDetailsQueryKey,
      organizationCreditsQueryKey,
      organizationNextCreditExpirationQueryKey,
      organizationExpiringCreditsQueryKey,
      organizationCreditBlocksQueryKey,
      organizationScopedQueryKey,
      adminListQueryKey,
    ]) {
      expectQueryInvalidated(key);
    }
    for (const key of [
      organizationSeatsQueryKey,
      organizationUsageStatsQueryKey,
      usageAnalyticsQueryKey,
    ]) {
      expectQueryNotInvalidated(key);
    }
    expectNoRootOrganizationInvalidation();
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
      refreshesSidebar: true,
    },
    {
      name: 'updating GitHub egress',
      useHook: () => organizationHooks.useUpdateGitHubEgressEnabled(),
      refreshesSidebar: false,
    },
  ])(
    'refreshes the organization GitHub installation summary after $name',
    ({ useHook, refreshesSidebar }) => {
      seedQuery(organizationGitHubInstallationsQueryKey);
      const mutation = readMutationOptions(useHook);

      mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

      expect(invalidatedKeys()).toContainEqual([
        ['githubApps', 'listOrganizationInstallations'],
        { input: { organizationId: 'org-1' }, type: 'query' },
      ]);
      expectQueryInvalidated(organizationGitHubInstallationsQueryKey);
      if (refreshesSidebar) {
        expect(invalidatedKeys()).toContainEqual([
          ['organizations', 'listSidebar'],
          { type: 'query' },
        ]);
      } else {
        expect(invalidatedKeys()).not.toContainEqual([
          ['organizations', 'listSidebar'],
          { type: 'query' },
        ]);
      }
      expectNoLegacyOrganizationKeys();
    }
  );

  it('invalidates admin organization details for the renamed organization', () => {
    seedQuery(organizationDetailsQueryKey);
    seedQuery(otherOrganizationDetailsQueryKey);
    const mutation = readMutationOptions(() => organizationHooks.useUpdateOrganizationName());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toContainEqual([
      ['organizations', 'admin', 'getDetails'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ]);
    expectQueryInvalidated(organizationDetailsQueryKey);
    expectQueryNotInvalidated(otherOrganizationDetailsQueryKey);
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates organization credit and expiration queries after updating a credit expiry date', () => {
    seedQuery(organizationCreditsQueryKey);
    seedQuery(organizationExpiringCreditsQueryKey);
    seedQuery(otherOrganizationDetailsQueryKey);
    const mutation = readMutationOptions(() => adminHooks.useUpdateOrganizationCreditExpiry());

    mutation.onSuccess?.(undefined, {
      organizationId: 'org-1',
      transactionId: '00000000-0000-4000-8000-000000000001',
      expiry_date: null,
    });

    expect(invalidatedKeys()).toContainEqual([
      ['organizations', 'admin', 'creditTransactions'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ]);
    expect(invalidatedKeys()).toContainEqual([
      ['organizations', 'admin', 'nextCreditExpiration'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ]);
    expect(invalidatedKeys()).toContainEqual([
      ['organizations', 'getCreditBlocks'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ]);
    expectQueryInvalidated(organizationCreditsQueryKey);
    expectQueryInvalidated(organizationExpiringCreditsQueryKey);
    expectQueryNotInvalidated(otherOrganizationDetailsQueryKey);
    expectNoLegacyOrganizationKeys();
  });
});
