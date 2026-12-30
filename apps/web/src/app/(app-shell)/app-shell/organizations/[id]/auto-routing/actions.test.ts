import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as AdminAuditModule from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type * as AutoRoutingAdminClientModule from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import type * as CustomRoutersModule from '@/lib/auto-routing-custom-routers';
import type * as ActionsModule from './actions';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('next/headers', () => ({
  headers: jest.fn(),
}));
jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembership>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRowsWithOrganization: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client', () => ({
  getAutoRoutingMode: jest.fn(),
  updateAutoRoutingMode: jest.fn(),
}));
jest.mock('@/lib/auto-routing-custom-routers', () => ({
  deleteCustomRouterCore: jest.fn(),
  listCustomRoutersCore: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  addAdminAuditMetadata: jest.fn(),
  adminActionContextFromHeaders: jest.fn(),
  runElevatedOrganizationWrite: jest.fn(),
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked modules and the module under test are required here, after the
// mocks are registered.
const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { loadEffectiveMembershipRowsWithOrganization } = jest.requireMock<
  typeof EffectiveMembership
>('@kilocode/web-shared/lib/organizations/effective-membership');
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { runElevatedOrganizationWrite, adminActionContextFromHeaders } = jest.requireMock<
  typeof AdminAuditModule
>('@kilocode/web-shared/lib/admin/admin-action-audit');
const { getAutoRoutingMode, updateAutoRoutingMode } = jest.requireMock<
  typeof AutoRoutingAdminClientModule
>('@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client');
const { deleteCustomRouterCore, listCustomRoutersCore } = jest.requireMock<
  typeof CustomRoutersModule
>('@/lib/auto-routing-custom-routers');
const {
  loadOrganizationAutoRouting,
  refreshOrganizationCustomRouters,
  updateOrganizationAutoRoutingMode,
  deleteOrganizationCustomRouter,
} = jest.requireActual<typeof ActionsModule>('./actions');

const mockReadActiveAppShellSession = jest.mocked(readActiveAppShellSession);
const mockLoadMembership = jest.mocked(loadEffectiveMembershipRowsWithOrganization);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockRunElevatedOrganizationWrite = jest.mocked(runElevatedOrganizationWrite);
const mockAdminActionContextFromHeaders = jest.mocked(adminActionContextFromHeaders);
const mockGetAutoRoutingMode = jest.mocked(getAutoRoutingMode);
const mockUpdateAutoRoutingMode = jest.mocked(updateAutoRoutingMode);
const mockListCustomRoutersCore = jest.mocked(listCustomRoutersCore);
const mockDeleteCustomRouterCore = jest.mocked(deleteCustomRouterCore);

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const organization = {
  id: ORG_ID,
  name: 'Acme',
  parent_organization_id: null,
  settings: {},
} as unknown as Organization;
const MODE_RESPONSE = {
  ownerType: 'org' as const,
  ownerId: ORG_ID,
  mode: 'cheapest' as const,
  configuredMode: 'cheapest' as const,
  defaultMode: 'cost_per_accuracy' as const,
};

const invalidInputs = [
  null,
  undefined,
  {},
  { organizationId: null },
  { organizationId: undefined },
  { organizationId: '' },
  { organizationId: 'not-a-uuid' },
] as unknown as { organizationId: string }[];

beforeEach(() => {
  jest.clearAllMocks();
  mockReadActiveAppShellSession.mockResolvedValue({
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    user: shellUser('user-1'),
  });
  mockLoadMembership.mockResolvedValue([
    {
      role: 'owner',
      organizationId: ORG_ID,
      membershipOrganizationId: ORG_ID,
      organization,
    },
  ] as never);
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockGetAutoRoutingMode.mockResolvedValue({ status: 200, body: MODE_RESPONSE });
  mockUpdateAutoRoutingMode.mockResolvedValue({ status: 200, body: MODE_RESPONSE });
  mockListCustomRoutersCore.mockResolvedValue({ routers: [], canCreate: false });
  mockDeleteCustomRouterCore.mockResolvedValue(undefined);
  mockAdminActionContextFromHeaders.mockReturnValue({} as never);
  mockRunElevatedOrganizationWrite.mockResolvedValue(MODE_RESPONSE as never);
});

describe.each([
  ['loadOrganizationAutoRouting', loadOrganizationAutoRouting],
  ['refreshOrganizationCustomRouters', refreshOrganizationCustomRouters],
])('%s input validation', (_name, action) => {
  it.each(invalidInputs)('returns a structured error for invalid input %#', async input => {
    await expect(action(input)).resolves.toEqual({
      ok: false,
      error: 'Invalid organization ID.',
    });
    expect(mockReadActiveAppShellSession).not.toHaveBeenCalled();
    expect(mockLoadMembership).not.toHaveBeenCalled();
  });

  it('still requires an active session for a valid organization ID', async () => {
    mockReadActiveAppShellSession.mockResolvedValue(null);

    await expect(
      action({ organizationId: '00000000-0000-4000-8000-000000000001' })
    ).resolves.toEqual({
      ok: false,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    });
    expect(mockReadActiveAppShellSession).toHaveBeenCalledTimes(1);
  });
});

const directActions: Array<{ name: string; run: () => Promise<unknown> }> = [
  {
    name: 'loadOrganizationAutoRouting',
    run: () => loadOrganizationAutoRouting({ organizationId: ORG_ID }),
  },
  {
    name: 'refreshOrganizationCustomRouters',
    run: () => refreshOrganizationCustomRouters({ organizationId: ORG_ID }),
  },
  {
    name: 'updateOrganizationAutoRoutingMode',
    run: () => updateOrganizationAutoRoutingMode({ organizationId: ORG_ID, mode: 'cheapest' }),
  },
  {
    name: 'deleteOrganizationCustomRouter',
    run: () => deleteOrganizationCustomRouter({ organizationId: ORG_ID, slug: 'router' }),
  },
];

describe.each(directActions)('$name direct call authorization', ({ run }) => {
  it('authorizes session, membership, and SSO exactly once per direct call', async () => {
    await expect(run()).resolves.toMatchObject({ ok: true });

    expect(mockReadActiveAppShellSession).toHaveBeenCalledTimes(1);
    expect(mockLoadMembership).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);
  });
});

describe('organization custom router ownership scope', () => {
  it('binds list and delete queries to the normalized organization owner', async () => {
    await loadOrganizationAutoRouting({ organizationId: ORG_ID });
    expect(mockListCustomRoutersCore).toHaveBeenCalledWith(
      expect.objectContaining({
        verifiedOrganizationId: ORG_ID,
        organization: expect.objectContaining({ id: ORG_ID }),
      })
    );

    mockListCustomRoutersCore.mockClear();
    await refreshOrganizationCustomRouters({ organizationId: ORG_ID });
    expect(mockListCustomRoutersCore).toHaveBeenCalledWith(
      expect.objectContaining({
        verifiedOrganizationId: ORG_ID,
        organization: expect.objectContaining({ id: ORG_ID }),
      })
    );

    await deleteOrganizationCustomRouter({ organizationId: ORG_ID, slug: 'router' });
    expect(mockDeleteCustomRouterCore).toHaveBeenCalledWith(
      expect.objectContaining({
        verifiedOrganizationId: ORG_ID,
        organization: expect.objectContaining({ id: ORG_ID }),
      }),
      { scope: 'org', slug: 'router' }
    );
  });
});
