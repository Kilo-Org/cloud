import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  loadPagesAuthQuotaSignals,
  PAGES_KILO_PASS_PAGE_LIMIT,
  PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT,
  resolvePagesAuthPageLimit,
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

function fakeDbReturning(rows: unknown[] | Error): DrizzleConnection {
  const where =
    rows instanceof Error ? jest.fn().mockRejectedValue(rows) : jest.fn().mockResolvedValue(rows);
  const leftJoin = jest.fn().mockReturnValue({ where });
  const innerJoin = jest.fn().mockReturnValue({ leftJoin });
  const from = jest.fn().mockReturnValue({ innerJoin });
  const select = jest.fn().mockReturnValue({ from });
  return { select } as unknown as DrizzleConnection;
}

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

describe('loadPagesAuthQuotaSignals', () => {
  test.each(['active', 'trialing', 'past_due', 'paused'] as const)(
    'treats Kilo Pass status %s as active',
    async status => {
      mockedGetKiloPassStateForUser.mockResolvedValueOnce({ status } as never);
      const signals = await loadPagesAuthQuotaSignals('user-1', fakeDbReturning([]), NOW);

      expect(signals.hasActiveKiloPass).toBe(true);
      expect(signals.paidOrganizationIds.size).toBe(0);
    }
  );

  test.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
    'treats ended Kilo Pass status %s as inactive',
    async status => {
      mockedGetKiloPassStateForUser.mockResolvedValueOnce({ status } as never);
      const signals = await loadPagesAuthQuotaSignals('user-1', fakeDbReturning([]), NOW);

      expect(signals.hasActiveKiloPass).toBe(false);
    }
  );

  test('treats a user with no Kilo Pass subscription as inactive', async () => {
    mockedGetKiloPassStateForUser.mockResolvedValueOnce(null);
    const signals = await loadPagesAuthQuotaSignals('user-1', fakeDbReturning([]), NOW);

    expect(signals.hasActiveKiloPass).toBe(false);
  });

  test('classifies paid, trial-bypass, and free-trial organizations from billing entitlements', async () => {
    mockedGetKiloPassStateForUser.mockResolvedValueOnce(null);
    const fromDb = fakeDbReturning([
      {
        organizationId: 'Org-Paid-Active',
        billingOrganizationId: 'Org-Paid-Active',
        billingCreatedAt: '2026-05-25T00:00:00.000Z',
        billingFreeTrialEndAt: null,
        billingRequireSeats: true,
        billingSettings: {},
        latestSeatPurchaseStatus: 'active',
      },
      {
        organizationId: 'Org-Bypass-No-Seats',
        billingOrganizationId: 'Org-Bypass-No-Seats',
        billingCreatedAt: '2026-05-25T00:00:00.000Z',
        billingFreeTrialEndAt: null,
        billingRequireSeats: false,
        billingSettings: {},
        latestSeatPurchaseStatus: null,
      },
      {
        organizationId: 'Org-Free-Trial',
        billingOrganizationId: 'Org-Free-Trial',
        billingCreatedAt: '2026-05-25T00:00:00.000Z',
        billingFreeTrialEndAt: null,
        billingRequireSeats: true,
        billingSettings: {},
        latestSeatPurchaseStatus: null,
      },
      {
        organizationId: 'Org-Canceled-Seats',
        billingOrganizationId: 'Org-Canceled-Seats',
        billingCreatedAt: '2026-05-25T00:00:00.000Z',
        billingFreeTrialEndAt: null,
        billingRequireSeats: true,
        billingSettings: {},
        latestSeatPurchaseStatus: 'canceled',
      },
      {
        organizationId: 'Org-Deleted-Parent',
        billingOrganizationId: null,
        billingCreatedAt: null,
        billingFreeTrialEndAt: null,
        billingRequireSeats: null,
        billingSettings: null,
        latestSeatPurchaseStatus: null,
      },
    ]);

    const signals = await loadPagesAuthQuotaSignals('user-1', fromDb, NOW);

    expect([...signals.paidOrganizationIds].sort()).toEqual([
      'org-bypass-no-seats',
      'org-paid-active',
    ]);
  });

  test('fails open when Kilo Pass lookup throws, preserving paid organization signals', async () => {
    mockedGetKiloPassStateForUser.mockRejectedValueOnce(new Error('db timeout'));
    const fromDb = fakeDbReturning([
      {
        organizationId: 'org-paid',
        billingOrganizationId: 'org-paid',
        billingCreatedAt: '2026-05-25T00:00:00.000Z',
        billingFreeTrialEndAt: null,
        billingRequireSeats: true,
        billingSettings: {},
        latestSeatPurchaseStatus: 'active',
      },
    ]);

    const signals = await loadPagesAuthQuotaSignals('user-1', fromDb, NOW);

    expect(signals.hasActiveKiloPass).toBe(false);
    expect(signals.paidOrganizationIds.has('org-paid')).toBe(true);
    expect(mockedWarnExceptInTest).toHaveBeenCalledTimes(1);
  });

  test('fails open when organization entitlement lookup throws, preserving Kilo Pass signal', async () => {
    mockedGetKiloPassStateForUser.mockResolvedValueOnce({ status: 'active' } as never);
    const fromDb = fakeDbReturning(new Error('connection reset'));

    const signals = await loadPagesAuthQuotaSignals('user-1', fromDb, NOW);

    expect(signals.hasActiveKiloPass).toBe(true);
    expect(signals.paidOrganizationIds.size).toBe(0);
    expect(mockedWarnExceptInTest).toHaveBeenCalledTimes(1);
  });
});
