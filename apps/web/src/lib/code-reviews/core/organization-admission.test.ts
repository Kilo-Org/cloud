import type * as CouncilEntitlementRule from './council-entitlement-rule';

const mockReadCachedOrganizationEntitlementClassification = jest.fn();
const mockLogExceptInTest = jest.fn();
const mockIsLocalCodeReviewDevelopmentEnabled = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isLocalCodeReviewDevelopmentEnabled: () => mockIsLocalCodeReviewDevelopmentEnabled(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  readCachedOrganizationEntitlementClassification: (...args: unknown[]) =>
    mockReadCachedOrganizationEntitlementClassification(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

jest.mock('./council-entitlement-rule', () => {
  const actual = jest.requireActual<typeof CouncilEntitlementRule>('./council-entitlement-rule');
  return {
    ...actual,
    isCouncilEntitledByClassification: jest.fn(actual.isCouncilEntitledByClassification),
  };
});

import {
  CODE_REVIEW_ADMISSION_CHECK_FAILED_EVENT,
  CODE_REVIEW_ADMISSION_SKIPPED_EVENT,
  logAutomatedReviewAdmissionSkipped,
  readAutomatedReviewAdmission,
  readAutomatedReviewEntitlement,
} from './organization-admission';
import { isCouncilEntitledByClassification } from './council-entitlement-rule';

const mockIsCouncilEntitledByClassification = jest.mocked(isCouncilEntitledByClassification);

const orgOwner = { type: 'org' as const, id: 'org-1', userId: 'bot-1' };

const activeTeamsEntitlement = {
  hasEntitlement: true,
  isTrialExpiredForEnforcement: false,
  billingOrganization: { plan: 'teams' },
};

const accessBlockedEntitlement = {
  hasEntitlement: false,
  isTrialExpiredForEnforcement: true,
  billingOrganization: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(false);
});

describe('readAutomatedReviewAdmission', () => {
  it('admits a personal owner without an organization lookup', async () => {
    await expect(
      readAutomatedReviewAdmission({ type: 'user', id: 'user-1', userId: 'user-1' }, 'github')
    ).resolves.toBe('admitted');
    expect(mockReadCachedOrganizationEntitlementClassification).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('admits an active organization', async () => {
    mockReadCachedOrganizationEntitlementClassification.mockResolvedValue(activeTeamsEntitlement);

    await expect(readAutomatedReviewAdmission(orgOwner, 'gitlab')).resolves.toBe('admitted');
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('reports an access-blocked organization as a confirmed block', async () => {
    mockReadCachedOrganizationEntitlementClassification.mockResolvedValue(accessBlockedEntitlement);

    await expect(readAutomatedReviewAdmission(orgOwner, 'github')).resolves.toBe('access_blocked');
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('resolves admission and council entitlement from one cached snapshot', async () => {
    mockReadCachedOrganizationEntitlementClassification.mockResolvedValue({
      hasEntitlement: true,
      isTrialExpiredForEnforcement: false,
      billingOrganization: { plan: 'enterprise' },
    });

    await expect(readAutomatedReviewEntitlement(orgOwner, 'github')).resolves.toEqual({
      admission: 'admitted',
      councilEntitled: true,
    });
    expect(mockReadCachedOrganizationEntitlementClassification).toHaveBeenCalledTimes(1);
  });

  it('grants council eligibility in local development without an organization lookup for personal owners', async () => {
    mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(true);

    await expect(
      readAutomatedReviewEntitlement({ type: 'user', id: 'user-1', userId: 'user-1' }, 'github')
    ).resolves.toEqual({ admission: 'admitted', councilEntitled: true });
    expect(mockReadCachedOrganizationEntitlementClassification).not.toHaveBeenCalled();
  });

  it('denies council eligibility for a lapsed enterprise organization', async () => {
    mockReadCachedOrganizationEntitlementClassification.mockResolvedValue({
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
      billingOrganization: { plan: 'enterprise' },
    });

    await expect(readAutomatedReviewEntitlement(orgOwner, 'github')).resolves.toEqual({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    expect(mockIsCouncilEntitledByClassification).toHaveBeenCalledWith({
      hasEntitlement: false,
      isTrialExpiredForEnforcement: true,
      billingOrganization: { plan: 'enterprise' },
    });
  });

  it('grants council eligibility in local development for organizations on any plan', async () => {
    mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(true);
    mockReadCachedOrganizationEntitlementClassification.mockResolvedValue(activeTeamsEntitlement);

    await expect(readAutomatedReviewEntitlement(orgOwner, 'github')).resolves.toEqual({
      admission: 'admitted',
      councilEntitled: true,
    });
  });

  it('reports a failed lookup as its own answer and never logs the query error', async () => {
    mockReadCachedOrganizationEntitlementClassification.mockRejectedValue(
      new Error(
        'Failed query: select "organization_seats_purchases" where organization_id = $1 -- params: sensitive-org-1'
      )
    );

    await expect(
      readAutomatedReviewAdmission(
        { type: 'org', id: 'sensitive-org-1', userId: 'bot-1' },
        'github'
      )
    ).resolves.toBe('check_failed');

    expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
    const record = JSON.parse(String(mockLogExceptInTest.mock.calls[0]?.[0])) as Record<
      string,
      unknown
    >;
    expect(record).toEqual({
      event: CODE_REVIEW_ADMISSION_CHECK_FAILED_EVENT,
      reason: 'organization_access_lookup_failed',
      platform: 'github',
    });
    expect(record.event).not.toBe(CODE_REVIEW_ADMISSION_SKIPPED_EVENT);

    const logText = JSON.stringify(mockLogExceptInTest.mock.calls);
    expect(logText).not.toContain('sensitive-org-1');
    expect(logText).not.toContain('Failed query');
    expect(logText).not.toContain('params');
  });
});

describe('logAutomatedReviewAdmissionSkipped', () => {
  it('records the confirmed block with a fixed reason and the platform only', () => {
    logAutomatedReviewAdmissionSkipped('gitlab');

    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      JSON.stringify({
        event: CODE_REVIEW_ADMISSION_SKIPPED_EVENT,
        reason: 'organization_access_blocked',
        platform: 'gitlab',
      })
    );
  });
});
