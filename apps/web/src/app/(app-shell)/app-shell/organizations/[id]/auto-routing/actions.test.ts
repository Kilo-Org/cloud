import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as GuardsModule from '@/lib/app-shell/guards';
import type * as ActionsModule from './actions';

jest.mock('next/headers', () => ({
  headers: jest.fn(),
}));
jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@/lib/app-shell/guards', () => ({
  loadAppShellOrganization: jest.fn(),
}));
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
const { loadAppShellOrganization } =
  jest.requireMock<typeof GuardsModule>('@/lib/app-shell/guards');
const { loadOrganizationAutoRouting, refreshOrganizationCustomRouters } =
  jest.requireActual<typeof ActionsModule>('./actions');

const mockReadActiveAppShellSession = jest.mocked(readActiveAppShellSession);
const mockLoadAppShellOrganization = jest.mocked(loadAppShellOrganization);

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
    expect(mockLoadAppShellOrganization).not.toHaveBeenCalled();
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
