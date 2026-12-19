import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CreateOrganizationDialog as CreateOrganizationDialogComponent } from '@/app/admin/components/CreateOrganizationDialog';
import type { CreateDemoOrganizationDialog as CreateDemoOrganizationDialogComponent } from '@/app/admin/components/CreateDemoOrganizationDialog';
import type { OrganizationAdminCreatedBy as OrganizationAdminCreatedByComponent } from '@/app/admin/components/OrganizationAdmin/OrganizationAdminCreatedBy';
import type { OrganizationAdminSalesDemoReset as OrganizationAdminSalesDemoResetComponent } from '@/app/admin/components/OrganizationAdmin/OrganizationAdminSalesDemoReset';
import type * as AdminOrganizationHooks from './hooks';
import type * as OrganizationHooks from '@/app/api/organizations/hooks';

globalThis.React = React;

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const mockInvalidateQueries = jest.fn();
const mockQueryClient = { invalidateQueries: mockInvalidateQueries };
const mockUseMutation = jest.fn((options: MutationOptions) => options);

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const proc = (path: string[]) => ({
    pathKey: () => path,
    queryKey: (input?: unknown) => [...path, input],
    queryOptions: (input?: unknown) => ({ queryKey: [...path, input] }),
    mutationOptions: (options: unknown) => options,
  });

  return {
    useTRPC: () => ({
      organizations: {
        pathKey: () => ['organizations'],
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
      usageAnalytics: { pathKey: () => ['usageAnalytics'] },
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
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
});

function invalidatedKeys(): unknown[][] {
  return mockInvalidateQueries.mock.calls.map(
    call => (call[0] as { queryKey: unknown[] }).queryKey
  );
}

function expectNoLegacyOrganizationKeys() {
  for (const key of invalidatedKeys()) {
    expect(key[0]).not.toBe('admin-organizations');
    expect(key[0]).not.toBe('admin-organization-details');
    expect(key[0]).not.toBe('organization');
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

describe('admin organization mutation cache invalidation', () => {
  it('refreshes the canonical admin organization list after creating an organization', () => {
    const mutation = renderComponent(
      createElement(CreateOrganizationDialog, { open: true, onOpenChange: jest.fn() })
    );

    mutation.onSuccess?.({ organization: { name: 'Acme' } });

    expect(invalidatedKeys()).toContainEqual(['organizations', 'admin', 'list']);
    expectNoLegacyOrganizationKeys();
  });

  it('refreshes the canonical admin organization list after creating a demo organization', () => {
    const mutation = renderComponent(
      createElement(CreateDemoOrganizationDialog, { open: true, onOpenChange: jest.fn() })
    );

    mutation.onSuccess?.({ organizationName: 'Demo', organizationId: 'org-1' });

    expect(invalidatedKeys()).toContainEqual(['organizations', 'admin', 'list']);
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates canonical organization queries after updating created-by', () => {
    const mutation = renderComponent(
      createElement(OrganizationAdminCreatedBy, { organizationId: 'org-1' })
    );

    mutation.onSuccess?.();

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        ['organizations', 'withMembers', { organizationId: 'org-1' }],
        ['organizations', 'admin', 'list'],
        ['organizations', 'admin', 'getDetails', { organizationId: 'org-1' }],
      ])
    );
    expectNoLegacyOrganizationKeys();
  });

  it('relies on canonical organization invalidation after resetting a demo organization', () => {
    const mutation = renderComponent(
      createElement(OrganizationAdminSalesDemoReset, { organizationId: 'org-1' })
    );

    mutation.onSuccess?.({ organizationName: 'Demo' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([['organizations'], ['usageAnalytics']])
    );
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates canonical member and admin list queries after deleting an organization', () => {
    const mutation = readMutationOptions(() => adminHooks.useDeleteOrganization());

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        ['organizations', 'withMembers', { organizationId: 'org-1' }],
        ['organizations', 'admin', 'list'],
      ])
    );
    expectNoLegacyOrganizationKeys();
  });

  it('invalidates the canonical organization members query after adding a member', () => {
    const mutation = readMutationOptions(() => adminHooks.useAddMember('org-1'));

    mutation.onSuccess?.();

    expect(invalidatedKeys()).toContainEqual([
      'organizations',
      'withMembers',
      { organizationId: 'org-1' },
    ]);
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
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([
        ['organizations'],
        ['organizations', 'admin', 'creditTransactions', { organizationId: 'org-1' }],
      ])
    );
    expectNoLegacyOrganizationKeys();
  });

  it.each([
    {
      name: 'setting the parent organization',
      useHook: () => adminHooks.useSetParentOrganization('org-1'),
      expectedKey: ['organizations', 'admin', 'getHierarchy', { organizationId: 'org-1' }],
    },
    {
      name: 'creating an admin organization',
      useHook: () => adminHooks.useCreateAdminOrganization('org-1'),
      expectedKey: ['organizations', 'admin', 'getHierarchy', { organizationId: 'org-1' }],
    },
    {
      name: 'binding a directory group',
      useHook: () => adminHooks.useBindDirectoryGroup('org-1'),
      expectedKey: ['organizations', 'admin', 'getHierarchy', { organizationId: 'org-1' }],
    },
  ])('relies on canonical invalidation after $name', ({ useHook, expectedKey }) => {
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.(undefined, { organizationId: 'org-1' });

    expect(invalidatedKeys()).toEqual(expect.arrayContaining([['organizations'], expectedKey]));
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
    const mutation = readMutationOptions(useHook);

    mutation.onSuccess?.();

    expect(invalidatedKeys()).toContainEqual(['organizations']);
    expectNoLegacyOrganizationKeys();
  });
});
