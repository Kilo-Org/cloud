import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type { OrganizationWithMembersResponse } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationInfoCard as OrganizationInfoCardComponent } from './OrganizationInfoCard';
import type { useExpiringCredits as UseExpiringCreditsHook } from './useExpiringCredits';

const mockUseOrganizationWithMembers = jest.fn();
const mockUseIsKiloAdmin = jest.fn<() => boolean>(() => mockIsKiloAdmin);
const mockUseUserOrganizationRole = jest.fn<() => OrganizationsModule.OrganizationRole | undefined>(
  () => mockRole
);
const mockGetExpiringCreditsQueryOptions = jest.fn(
  (input: unknown, options?: { enabled?: boolean }) => ({ input, ...options })
);
const mockUseQuery = jest.fn();

let mockIsKiloAdmin = false;
let mockRole: OrganizationsModule.OrganizationRole = 'member';

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({ children, href }: { children?: React.ReactNode; href: string }) =>
      ReactActual.createElement('a', { href }, children),
  };
});

jest.mock('@/app/api/organizations/hooks', () => {
  const hook = () => ({ mutateAsync: jest.fn(), isPending: false });
  return {
    useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
    useUpdateOrganizationName: hook,
    useUpdateCompanyDomain: hook,
    useUpdateSuppressTrialMessaging: hook,
    useUpdateKiloEncrypt: hook,
    useUpdateGitHubEgressEnabled: hook,
    useUpdateAllowNonSsoSignInMethods: hook,
  };
});

jest.mock('@/components/organizations/OrganizationContext', () => {
  const { canManageOrganizationBilling } = jest.requireActual(
    '@kilocode/app-shared/organizations'
  ) as typeof OrganizationsModule;
  return {
    useIsKiloAdmin: () => mockUseIsKiloAdmin(),
    useUserOrganizationRole: () => mockUseUserOrganizationRole(),
    useCanManageOrganizationBilling: () =>
      canManageOrganizationBilling(mockUseUserOrganizationRole(), {
        isKiloAdmin: mockUseIsKiloAdmin(),
      }),
  };
});

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAdminOrganizationHierarchy: () => ({ data: null }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      getExpiringCredits: {
        queryOptions: (input: unknown, options?: { enabled?: boolean }) =>
          mockGetExpiringCreditsQueryOptions(input, options),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

jest.mock('./AnimatedDollars', () => ({
  AnimatedDollars: ({ dollars }: { dollars: number }) => {
    const ReactActual = jest.requireActual('react') as typeof React;
    return ReactActual.createElement('span', null, dollars.toFixed(2));
  },
}));

jest.mock('./SpendingAlertsModal', () => ({ SpendingAlertsModal: () => null }));
jest.mock('./OrganizationSalesDemoResetButton', () => ({
  OrganizationSalesDemoResetButton: () => null,
}));
jest.mock('@/components/payment/BuyOrganizationCreditsDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/SeatsRequirementDialog', () => ({
  SeatsRequirementDialog: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/PlanDialog', () => ({
  PlanDialog: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/TrialEndDateDialog', () => ({
  TrialEndDateDialog: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/OssSponsorshipDialog', () => ({
  OssSponsorshipDialog: () => null,
}));
jest.mock('@/app/admin/support-access/AdminViewOrganizationButton', () => ({
  AdminViewOrganizationButton: () => null,
}));

const mockOrganization = {
  id: 'org_123',
  name: 'Acme Org',
  company_domain: 'acme.com',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  total_microdollars_acquired: 10_000_000,
  microdollars_used: 2_000_000,
  deleted_at: null,
  auto_top_up_enabled: false,
  settings: {},
} as unknown as OrganizationWithMembersResponse;

const mockExpiringCredits = {
  data: {
    expiringCreditGroups: [{ expiry_date: '2027-01-01T00:00:00.000Z', balance_mUsd: 5_000_000 }],
  },
};

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationInfoCard: typeof OrganizationInfoCardComponent;
let useExpiringCredits: typeof UseExpiringCreditsHook;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationInfoCard } = await import('./OrganizationInfoCard'));
  ({ useExpiringCredits } = await import('./useExpiringCredits'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsKiloAdmin = false;
  mockRole = 'member';
  mockUseIsKiloAdmin.mockImplementation(() => mockIsKiloAdmin);
  mockUseUserOrganizationRole.mockImplementation(() => mockRole);
  mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });
  mockUseQuery.mockReturnValue(mockExpiringCredits);
});

function renderInfoCard() {
  return renderToStaticMarkup(
    createElement(OrganizationInfoCard, { organizationId: mockOrganization.id })
  );
}

describe('useExpiringCredits', () => {
  function CreditsProbe() {
    const groups = useExpiringCredits('org_123');
    return createElement('div', null, `groups:${groups.length}`);
  }

  it('defaults to enabled so existing callers keep fetching expiring credits', () => {
    const html = renderToStaticMarkup(createElement(CreditsProbe));

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: true }
    );
    expect(html).toContain('groups:1');
  });
});

describe('OrganizationInfoCard billing capability gating', () => {
  it('disables the expiring-credits query for members who cannot manage billing', () => {
    mockRole = 'member';

    const html = renderInfoCard();

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: false }
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      expect.objectContaining({ input: { organizationId: 'org_123' }, enabled: false })
    );
    expect(html).not.toContain('Balance');
  });

  it('keeps fetching and rendering expiring credits for billing-capable members', () => {
    mockRole = 'admin';

    const html = renderInfoCard();

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: true }
    );
    expect(html).toContain('Balance');
    expect(html).toContain('expiring at');
  });

  it('keeps fetching and rendering expiring credits for Kilo admins in member orgs', () => {
    mockIsKiloAdmin = true;
    mockRole = 'member';

    const html = renderInfoCard();

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: true }
    );
    expect(html).toContain('Balance');
    expect(html).toContain('expiring at');
  });
});
