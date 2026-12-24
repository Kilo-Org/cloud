import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type * as TrialMiddleware from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type * as OrganizationUtils from '@kilocode/web-shared/routers/organizations/utils';
import type * as OrganizationTrialStatusModule from './organization-trial-status';
import type { OrganizationTrialStatusContext } from './organization-trial-status';

jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  classifyBillingOrganization: jest.fn(),
  readOrganizationEntitlementClassification: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  getOrganizationsAccessRoles: jest.fn(),
  assertOrganizationSso: jest.fn(),
}));

const { getOrganizationTrialStatus } = jest.requireActual<typeof OrganizationTrialStatusModule>(
  './organization-trial-status'
);

const trialMiddleware = jest.requireMock<typeof TrialMiddleware>(
  '@kilocode/web-shared/lib/organizations/trial-middleware'
);
const mockClassifyBillingOrganization = jest.mocked(trialMiddleware.classifyBillingOrganization);
const mockReadOrganizationEntitlementClassification = jest.mocked(
  trialMiddleware.readOrganizationEntitlementClassification
);
const organizationUtils = jest.requireMock<typeof OrganizationUtils>(
  '@kilocode/web-shared/routers/organizations/utils'
);
const mockGetOrganizationsAccessRoles = jest.mocked(organizationUtils.getOrganizationsAccessRoles);
const mockAssertOrganizationSso = jest.mocked(organizationUtils.assertOrganizationSso);

const context: OrganizationTrialStatusContext = {
  user: { id: 'user-1' },
  browserSso: { ssoOrganizationId: 'parent-org' },
};

function organization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: 'org-1',
    name: 'Org One',
    plan: 'teams',
    created_at: '2026-01-01T00:00:00.000Z',
    free_trial_end_at: '2026-01-15T00:00:00.000Z',
    require_seats: true,
    settings: {},
    parent_organization_id: null,
    ...overrides,
  } as unknown as Organization;
}

describe('getOrganizationTrialStatus', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it.each([
    { label: 'seats not required', overrides: { require_seats: false } },
    {
      label: 'OSS sponsorship',
      overrides: { settings: { oss_sponsorship_tier: 2 as const } },
    },
    {
      label: 'suppressed trial messaging',
      overrides: { settings: { suppress_trial_messaging: true } },
    },
  ])('classifies a root bypass ($label) without any entitlement query', async ({ overrides }) => {
    const org = organization({
      ...overrides,
      free_trial_end_at: '2020-01-10T00:00:00.000Z',
    });

    const payload = await getOrganizationTrialStatus({
      organizationId: org.id,
      organization: org,
      access: { kind: 'member', role: 'owner' },
      includeCheckoutTarget: true,
      context,
    });

    expect(mockClassifyBillingOrganization).not.toHaveBeenCalled();
    expect(mockReadOrganizationEntitlementClassification).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      status: 'subscribed',
      plan: 'teams',
      isParentManaged: false,
      checkoutOrganization: { id: org.id, name: org.name, plan: org.plan },
    });
    expect(payload.trialEndsAt).toBe('2020-01-10T00:00:00.000Z');
  });

  it('classifies a seat-required root without re-reading organizations', async () => {
    const org = organization();
    mockClassifyBillingOrganization.mockResolvedValue({
      displayStatus: 'trial_expired_soft',
      daysRemaining: -2,
      bypassReason: null,
      hasEntitlement: true,
      hasPaidSeatEntitlement: false,
      isTrialExpiredForEnforcement: false,
      trialStatus: 'trial_expired_soft',
    });

    const payload = await getOrganizationTrialStatus({
      organizationId: org.id,
      organization: org,
      access: { kind: 'member', role: 'member' },
      includeCheckoutTarget: true,
      context,
    });

    expect(mockClassifyBillingOrganization).toHaveBeenCalledWith(org);
    expect(mockReadOrganizationEntitlementClassification).not.toHaveBeenCalled();
    expect(payload).toEqual({
      status: 'trial_expired_soft',
      daysRemaining: -2,
      trialEndsAt: '2026-01-15T00:00:00.000Z',
      plan: 'teams',
      isParentManaged: false,
      checkoutOrganization: null,
    });
  });

  it('returns a checkout target for a parent-managed child with billing role and SSO', async () => {
    const child = organization({ id: 'child-org', parent_organization_id: 'parent-org' });
    const parent = organization({ id: 'parent-org', name: 'Parent Org', plan: 'enterprise' });
    mockReadOrganizationEntitlementClassification.mockResolvedValue({
      displayStatus: 'trial_active',
      daysRemaining: 5,
      bypassReason: null,
      hasEntitlement: true,
      hasPaidSeatEntitlement: false,
      isTrialExpiredForEnforcement: false,
      trialStatus: 'trial_active',
      billingOrganization: parent,
    });
    mockGetOrganizationsAccessRoles.mockResolvedValue(
      new Map<string, OrganizationRole>([['parent-org', 'owner']])
    );
    mockAssertOrganizationSso.mockResolvedValue(undefined);

    const payload = await getOrganizationTrialStatus({
      organizationId: 'CHILD-ORG',
      organization: child,
      access: { kind: 'member', role: 'billing_manager' },
      includeCheckoutTarget: true,
      context,
    });

    expect(mockReadOrganizationEntitlementClassification).toHaveBeenCalledWith('child-org');
    expect(mockGetOrganizationsAccessRoles.mock.calls[0]?.[1]).toEqual(['parent-org']);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(expect.anything(), 'parent-org');
    expect(payload).toMatchObject({
      status: 'trial_active',
      isParentManaged: true,
      checkoutOrganization: {
        id: 'parent-org',
        name: 'Parent Org',
        plan: 'enterprise',
      },
    });
  });

  it('hides checkout when the parent SSO check is forbidden', async () => {
    const child = organization({ id: 'child-org', parent_organization_id: 'parent-org' });
    const parent = organization({ id: 'parent-org', name: 'Parent Org' });
    mockReadOrganizationEntitlementClassification.mockResolvedValue({
      displayStatus: 'trial_expired_soft',
      daysRemaining: -2,
      bypassReason: null,
      hasEntitlement: true,
      hasPaidSeatEntitlement: false,
      isTrialExpiredForEnforcement: false,
      trialStatus: 'trial_expired_soft',
      billingOrganization: parent,
    });
    mockGetOrganizationsAccessRoles.mockResolvedValue(
      new Map<string, OrganizationRole>([['parent-org', 'billing_manager']])
    );
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const payload = await getOrganizationTrialStatus({
      organizationId: child.id,
      organization: child,
      access: { kind: 'member', role: 'billing_manager' },
      includeCheckoutTarget: true,
      context,
    });

    expect(payload.checkoutOrganization).toBeNull();
  });

  it('fails closed when a child organization has no billing parent', async () => {
    const child = organization({ id: 'child-org', parent_organization_id: 'parent-org' });
    mockReadOrganizationEntitlementClassification.mockResolvedValue({
      billingOrganization: null,
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
    });

    await expect(
      getOrganizationTrialStatus({
        organizationId: child.id,
        organization: child,
        access: { kind: 'member', role: 'owner' },
        includeCheckoutTarget: true,
        context,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Billing organization unavailable' });
  });
});
