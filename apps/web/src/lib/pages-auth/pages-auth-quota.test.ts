import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  loadHasActiveKiloPass,
  paidOrganizationIdsFromProfileRows,
  PAGES_KILO_PASS_PAGE_LIMIT,
  PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT,
  resolvePagesAuthPageLimit,
  type ProfileOrganizationEntitlementRow,
} from './pages-auth-quota';

jest.mock('@kilocode/web-shared/lib/kilo-pass/state', () => ({
  getKiloPassStateForUser: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
}));

const mockedGetKiloPassStateForUser = jest.mocked(getKiloPassStateForUser);
const mockedWarnExceptInTest = jest.mocked(warnExceptInTest);

const NOW = new Date('2026-06-01T12:00:00.000Z');
const FROM_DB = {} as DrizzleConnection;

function requiredSsoPolicy(organizationId: string): EffectiveOrganizationSsoPolicy {
  return {
    status: 'required',
    organizationId,
    source: 'self',
    sourceOrganizationId: organizationId,
    domains: ['acme.test'],
  };
}

function notRequiredSsoPolicy(organizationId: string): EffectiveOrganizationSsoPolicy {
  return { status: 'not_required', organizationId };
}

function profileRow(
  organizationId: string,
  overrides: {
    billingEntitlement?: ProfileOrganizationEntitlementRow['billingEntitlement'];
    latestSeatPurchaseStatus?: string | null;
  } = {}
): ProfileOrganizationEntitlementRow {
  return {
    organization: { id: organizationId },
    billingEntitlement: overrides.billingEntitlement ?? {
      created_at: '2026-05-25T00:00:00.000Z',
      free_trial_end_at: null,
      require_seats: true,
      settings: {},
    },
    latestSeatPurchaseStatus: overrides.latestSeatPurchaseStatus ?? null,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('resolvePagesAuthPageLimit', () => {
  test('returns undefined for a free user with no organizations', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [],
        ssoPolicies: new Map(),
        signals: { hasActiveKiloPass: false, paidOrganizationIds: new Set() },
      })
    ).toBeUndefined();
  });

  test('returns undefined for a user in only a free, non-SSO organization', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [{ id: 'org-free' }],
        ssoPolicies: new Map([['org-free', notRequiredSsoPolicy('org-free')]]),
        signals: { hasActiveKiloPass: false, paidOrganizationIds: new Set() },
      })
    ).toBeUndefined();
  });

  test('returns 500 for an active Kilo Pass user with no paid or SSO organizations', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [{ id: 'org-free' }],
        ssoPolicies: new Map([['org-free', notRequiredSsoPolicy('org-free')]]),
        signals: { hasActiveKiloPass: true, paidOrganizationIds: new Set() },
      })
    ).toBe(PAGES_KILO_PASS_PAGE_LIMIT);
  });

  test('returns 1000 for a member of an admitted paid organization', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [{ id: 'Org-Paid' }],
        ssoPolicies: new Map([['org-paid', notRequiredSsoPolicy('org-paid')]]),
        signals: { hasActiveKiloPass: false, paidOrganizationIds: new Set(['org-paid']) },
      })
    ).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);
  });

  test('returns 1000 for a member of an admitted SSO organization', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [{ id: 'Org-Sso' }],
        ssoPolicies: new Map([['org-sso', requiredSsoPolicy('org-sso')]]),
        signals: { hasActiveKiloPass: false, paidOrganizationIds: new Set() },
      })
    ).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);
  });

  test('returns 1000 when a user has both Kilo Pass and a paid or SSO organization', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [{ id: 'org-paid' }],
        ssoPolicies: new Map([['org-paid', notRequiredSsoPolicy('org-paid')]]),
        signals: { hasActiveKiloPass: true, paidOrganizationIds: new Set(['org-paid']) },
      })
    ).toBe(PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT);
  });

  test('ignores paid or SSO organizations that were not admitted into the exchange result', () => {
    expect(
      resolvePagesAuthPageLimit({
        admittedOrganizations: [{ id: 'org-free' }],
        ssoPolicies: new Map([
          ['org-free', notRequiredSsoPolicy('org-free')],
          ['org-sso-hidden', requiredSsoPolicy('org-sso-hidden')],
        ]),
        signals: {
          hasActiveKiloPass: false,
          paidOrganizationIds: new Set(['org-paid-hidden']),
        },
      })
    ).toBeUndefined();
  });
});

describe('loadHasActiveKiloPass', () => {
  test.each(['active', 'trialing', 'past_due', 'paused'] as const)(
    'treats Kilo Pass status %s as active',
    async status => {
      mockedGetKiloPassStateForUser.mockResolvedValueOnce({ status } as never);

      await expect(loadHasActiveKiloPass('user-1', FROM_DB)).resolves.toBe(true);
      expect(mockedGetKiloPassStateForUser).toHaveBeenCalledWith(FROM_DB, 'user-1');
    }
  );

  test.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
    'treats ended Kilo Pass status %s as inactive',
    async status => {
      mockedGetKiloPassStateForUser.mockResolvedValueOnce({ status } as never);

      await expect(loadHasActiveKiloPass('user-1', FROM_DB)).resolves.toBe(false);
    }
  );

  test('treats a user with no Kilo Pass subscription as inactive', async () => {
    mockedGetKiloPassStateForUser.mockResolvedValueOnce(null);

    await expect(loadHasActiveKiloPass('user-1', FROM_DB)).resolves.toBe(false);
  });

  test('fails open and logs when the Kilo Pass lookup throws', async () => {
    mockedGetKiloPassStateForUser.mockRejectedValueOnce(new Error('db timeout'));

    await expect(loadHasActiveKiloPass('user-1', FROM_DB)).resolves.toBe(false);
    expect(mockedWarnExceptInTest).toHaveBeenCalledTimes(1);
  });
});

describe('paidOrganizationIdsFromProfileRows', () => {
  test('classifies paid, trial-bypass, and free-trial organizations from billing entitlements', () => {
    const rows: ProfileOrganizationEntitlementRow[] = [
      profileRow('Org-Paid-Active', { latestSeatPurchaseStatus: 'active' }),
      profileRow('Org-Bypass-No-Seats', {
        billingEntitlement: {
          created_at: '2026-05-25T00:00:00.000Z',
          free_trial_end_at: null,
          require_seats: false,
          settings: undefined,
        },
        latestSeatPurchaseStatus: null,
      }),
      profileRow('Org-Free-Trial', { latestSeatPurchaseStatus: null }),
      profileRow('Org-Canceled-Seats', { latestSeatPurchaseStatus: 'canceled' }),
      profileRow('Org-Deleted-Parent', {
        billingEntitlement: null,
        latestSeatPurchaseStatus: null,
      }),
    ];

    const paidIds = paidOrganizationIdsFromProfileRows(rows, NOW);

    expect([...paidIds].sort()).toEqual(['org-bypass-no-seats', 'org-paid-active']);
  });

  test('evaluates access-block filtering and paid status at the same timestamp', () => {
    const rows = [profileRow('Org-Paid', { latestSeatPurchaseStatus: 'active' })];

    expect(paidOrganizationIdsFromProfileRows(rows, NOW).has('org-paid')).toBe(true);
  });

  test('returns an empty set for no rows', () => {
    expect(paidOrganizationIdsFromProfileRows([], NOW).size).toBe(0);
  });
});
