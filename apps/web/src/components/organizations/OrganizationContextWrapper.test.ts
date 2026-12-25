import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  OrganizationRole,
  OrganizationWithMembersResponse,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import { useLockableContainerContext } from '@/contexts/LockableContainerContext';
import {
  useCanManageOrganizationBilling,
  useIsKiloAdmin,
  useUserOrganizationRole,
} from './OrganizationContext';
import type { OrganizationAdminContextProvider as OrganizationAdminContextProviderComponent } from './OrganizationContextWrapper';
import type { OrganizationTrialWrapper as OrganizationTrialWrapperComponent } from './OrganizationTrialWrapper';

jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTesting: () => ({ assumedRole: mockAssumedRole }),
  useRoleTestingSafe: () => ({ assumedRole: mockAssumedRole }),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ isAdmin: mockIsKiloAdmin, email: 'parent@example.com' }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (id: string, options?: { enabled?: boolean }) =>
    mockUseOrganizationWithMembers(id, options),
  useOrganizationTrial: () => ({
    data: { ...mockTrial, checkoutOrganization: mockCheckoutOrganization },
  }),
}));

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Container = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Dialog: Container,
    DialogContent: Container,
    DialogDescription: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogTitle: Container,
  };
});
jest.mock('./UpgradeTrialDialog', () => ({ UpgradeTrialDialog: () => null }));

let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;
let mockIsKiloAdmin = false;
let mockPathname = '/organizations/child';
let mockTrial: {
  status:
    | 'trial_active'
    | 'trial_ending_soon'
    | 'trial_ending_very_soon'
    | 'trial_expires_today'
    | 'trial_expired_soft'
    | 'trial_expired_hard'
    | 'subscribed';
  plan: 'enterprise';
  trialEndsAt: string;
  daysRemaining: number;
  isParentManaged: boolean;
};
const authorizedCheckout = { id: 'parent', name: 'Billing parent', plan: 'enterprise' } as const;
let mockCheckoutOrganization: typeof authorizedCheckout | null = authorizedCheckout;

const mockUseOrganizationWithMembers = jest.fn((_id: string, _options?: { enabled?: boolean }) => ({
  data: mockOrganization,
}));

const mockOrganization = {
  id: 'child',
  name: 'Child organization',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  microdollars_used: 0,
  total_microdollars_acquired: 0,
  next_credit_expiration_at: null,
  stripe_customer_id: null,
  auto_top_up_enabled: false,
  settings: {},
  seat_count: 0,
  require_seats: false,
  created_by_kilo_user_id: null,
  deleted_at: null,
  sso_domains: [],
  parent_organization_id: 'parent',
  plan: 'teams',
  free_trial_end_at: '2099-01-01T00:00:00.000Z',
  company_domain: null,
  callerRole: 'owner',
  members: [],
  childOrganizations: [],
  effectiveSsoPolicy: { required: false, source: null, domains: [], configurationError: false },
} satisfies OrganizationWithMembersResponse;

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationAdminContextProvider: typeof OrganizationAdminContextProviderComponent;
let OrganizationTrialWrapper: typeof OrganizationTrialWrapperComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationAdminContextProvider } = await import('./OrganizationContextWrapper'));
  ({ OrganizationTrialWrapper } = await import('./OrganizationTrialWrapper'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  mockUseOrganizationWithMembers.mockClear();
  mockAssumedRole = null;
  mockIsKiloAdmin = false;
  mockPathname = '/organizations/child';
  mockCheckoutOrganization = authorizedCheckout;
  mockTrial = {
    status: 'trial_ending_soon',
    plan: 'enterprise',
    trialEndsAt: '2026-07-14T12:00:00.000Z',
    daysRemaining: 5,
    isParentManaged: true,
  };
});

function Permissions() {
  const role = useUserOrganizationRole();
  return createElement('output', {
    'data-role': role,
    'data-manage-members': canManageOrganization(role),
    'data-manage-billing': canManageOrganizationBilling(role),
    'data-context-manage-billing': useCanManageOrganizationBilling(),
    'data-kilo-admin': useIsKiloAdmin(),
  });
}

function renderPermissions(role: OrganizationRole) {
  return renderToStaticMarkup(
    createElement(OrganizationAdminContextProvider, { role, children: createElement(Permissions) })
  );
}

function LockState() {
  const { isLocked } = useLockableContainerContext();
  return createElement('output', { 'data-locked': String(isLocked) });
}

function renderTrial(
  role: OrganizationRole,
  organizationId = mockOrganization.id,
  organizationName = mockOrganization.name
) {
  return renderToStaticMarkup(
    createElement(OrganizationTrialWrapper, {
      organizationId,
      organizationName,
      role,
      children: createElement(
        React.Fragment,
        null,
        createElement('div', null, 'Organization content'),
        createElement(LockState)
      ),
    })
  );
}

describe('OrganizationAdminContextProvider effective roles', () => {
  it.each([
    { role: 'owner', manageMembers: true, manageBilling: true },
    { role: 'admin', manageMembers: true, manageBilling: true },
    { role: 'billing_manager', manageMembers: false, manageBilling: true },
    { role: 'member', manageMembers: false, manageBilling: false },
  ] as const)(
    'uses the authorized $role role without a direct child membership',
    ({ role, manageMembers, manageBilling }) => {
      const html = renderPermissions(role);

      expect(html).toContain(`data-role="${role}"`);
      expect(html).toContain(`data-manage-members="${manageMembers}"`);
      expect(html).toContain(`data-manage-billing="${manageBilling}"`);
      expect(html).toContain('data-kilo-admin="false"');
    }
  );

  it('preserves assumed roles for role testing', () => {
    mockAssumedRole = 'member';
    const html = renderPermissions('owner');

    expect(html).toContain('data-role="member"');
    expect(html).toContain('data-manage-members="false"');
    expect(html).toContain('data-manage-billing="false"');
    expect(html).toContain('data-kilo-admin="false"');
  });

  it('drops platform-admin status while role-testing a non-admin role', () => {
    mockAssumedRole = 'member';
    mockIsKiloAdmin = true;
    const html = renderPermissions('owner');

    expect(html).toContain('data-role="member"');
    expect(html).toContain('data-context-manage-billing="false"');
    expect(html).toContain('data-kilo-admin="false"');
  });

  it('preserves the Kilo admin testing override', () => {
    mockAssumedRole = 'KILO ADMIN';
    const html = renderPermissions('member');

    expect(html).toContain('data-role="owner"');
    expect(html).toContain('data-kilo-admin="true"');
  });

  it('preserves Kilo staff status from the session', () => {
    mockIsKiloAdmin = true;
    const html = renderPermissions('member');

    expect(html).toContain('data-role="member"');
    expect(html).toContain('data-context-manage-billing="true"');
    expect(html).toContain('data-kilo-admin="true"');
  });
});

describe('OrganizationTrialWrapper effective roles', () => {
  it.each([
    {
      status: 'trial_active',
      pathname: '/organizations/child',
      expectLocked: false,
      daysRemaining: 5,
    },
    {
      status: 'subscribed',
      pathname: '/organizations/child',
      expectLocked: false,
      daysRemaining: 0,
    },
    {
      status: 'trial_expired_soft',
      pathname: '/organizations/child',
      expectLocked: true,
      daysRemaining: -5,
    },
    {
      status: 'trial_expired_hard',
      pathname: '/organizations/child',
      expectLocked: true,
      daysRemaining: -5,
    },
    {
      status: 'trial_expired_hard',
      pathname: '/organizations/child/payment-details',
      expectLocked: false,
      daysRemaining: -5,
    },
  ] as const)(
    'renders $status at $pathname without fetching organization members',
    ({ status, pathname, expectLocked, daysRemaining }) => {
      mockTrial = {
        status,
        plan: 'enterprise',
        trialEndsAt: '2026-07-09T12:00:00.000Z',
        daysRemaining,
        isParentManaged: true,
      };
      mockPathname = pathname;

      const html = renderTrial('owner');

      expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
      if (expectLocked) {
        expect(html).toContain('Access Blocked');
        expect(html).toContain('Child organization');
      } else {
        expect(html).not.toContain('Access Blocked');
      }
    }
  );

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'offers checkout to an authorized parent %s and displays the effective trial',
    role => {
      const html = renderTrial(role);

      expect(html).toContain('Checkout Now');
      expect(html).toContain('Organization content');
      expect(html).toContain('July 14, 2026');
      expect(html).toContain('Enterprise Trial Ending Soon');
      expect(html).not.toContain('billing owner');
    }
  );

  it('directs a child-only owner to the parent billing owner instead of checkout', () => {
    mockCheckoutOrganization = null;
    const html = renderTrial('owner');

    expect(html).not.toContain('Checkout Now');
    expect(html).toContain('Contact your parent organization');
    expect(html).toContain('billing owner to subscribe.');
  });

  it('preserves the assumed member role on trial pages', () => {
    mockAssumedRole = 'member';

    expect(renderTrial('owner')).not.toContain('Checkout Now');
  });

  describe('hard-expired trial invoice access', () => {
    beforeEach(() => {
      mockTrial = {
        status: 'trial_expired_hard',
        plan: 'enterprise',
        trialEndsAt: '2026-07-09T12:00:00.000Z',
        daysRemaining: -5,
        isParentManaged: true,
      };
    });

    it.each(['owner', 'admin', 'billing_manager'] as const)(
      'allows read-only payment details for %s without the blocking dialog',
      role => {
        mockPathname = '/organizations/child/payment-details';
        const html = renderTrial(role);

        expect(html).not.toContain('Access Blocked');
        expect(html).not.toContain('View Invoices');
        expect(html).toContain('Organization content');
        expect(html).toContain('Free Kilo Enterprise Trial Has Ended');
        expect(html).toContain('Checkout Now');
        expect(html).toContain('data-locked="true"');
      }
    );

    it('allows read-only payment details for a billing role without a checkout organization', () => {
      mockCheckoutOrganization = null;
      mockPathname = '/organizations/child/payment-details';
      const html = renderTrial('billing_manager');

      expect(html).not.toContain('Access Blocked');
      expect(html).toContain('Organization content');
      expect(html).toContain('Contact your parent organization');
      expect(html).not.toContain('Checkout Now');
      expect(html).toContain('data-locked="true"');
    });

    it('matches the organization payment-details route case-insensitively and with a trailing slash', () => {
      mockPathname = '/organizations/CHILD/payment-details/';

      expect(renderTrial('owner')).not.toContain('Access Blocked');
    });

    it('decodes a URL-encoded organization ID in the payment-details route', () => {
      mockPathname = '/organizations/child%20org/payment-details';

      expect(renderTrial('owner', 'Child Org')).not.toContain('Access Blocked');
    });

    it.each([
      '/organizations/child',
      '/organizations/child/members',
      '/organizations/other/payment-details',
      '/organizations/child/payment-details/history',
    ])('keeps the blocking dialog on other routes (%s)', pathname => {
      mockPathname = pathname;
      const html = renderTrial('owner');

      expect(html).toContain('Access Blocked');
      expect(html).toContain('View Invoices');
      expect(html).toContain('href="/organizations/child/payment-details"');
    });

    it('keeps the non-dismissible dialog for non-billing member roles on payment details', () => {
      mockPathname = '/organizations/child/payment-details';
      const html = renderTrial('member');

      expect(html).toContain('Access Blocked');
      expect(html).not.toContain('View Invoices');
      expect(html).not.toContain('Checkout Now');
      expect(html).toContain('data-locked="true"');
    });

    it('keeps the non-dismissible dialog for an assumed member role on payment details', () => {
      mockAssumedRole = 'member';
      mockPathname = '/organizations/child/payment-details';
      const html = renderTrial('owner');

      expect(html).toContain('Access Blocked');
      expect(html).not.toContain('View Invoices');
      expect(html).not.toContain('Checkout Now');
    });

    it('does not add View Invoices for non-billing roles on other organization routes', () => {
      mockPathname = '/organizations/child';
      const html = renderTrial('member');

      expect(html).toContain('Access Blocked');
      expect(html).not.toContain('View Invoices');
    });
  });

  it('keeps soft-expired trial dialogs unchanged on payment details', () => {
    mockTrial = {
      status: 'trial_expired_soft',
      plan: 'enterprise',
      trialEndsAt: '2026-07-09T12:00:00.000Z',
      daysRemaining: -5,
      isParentManaged: true,
    };
    mockPathname = '/organizations/child/payment-details';
    const html = renderTrial('owner');

    expect(html).toContain('Access Blocked');
    expect(html).toContain('Browse Read-Only');
    expect(html).not.toContain('View Invoices');
    expect(html).toContain('data-locked="true"');
  });
});
