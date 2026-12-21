import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationDashboard as OrganizationDashboardComponent } from './OrganizationDashboard';

const mockUseOrganizationWithMembers = jest.fn();
let mockIsKiloAdmin = false;
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({
    status: 'authenticated',
    identityPending: false,
    isAdmin: mockIsKiloAdmin,
  }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({ assumedRole: mockAssumedRole }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      kiloclaw: {
        listActiveInstances: {
          queryOptions: (input: unknown) => ({ input }),
        },
      },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isError: false }),
}));
jest.mock('./OrganizationPageHeader', () => ({ OrganizationPageHeader: () => null }));
jest.mock('./OrganizationInfoCard', () => ({ OrganizationInfoCard: () => null }));
jest.mock('./OrganizationMembersCard', () => ({ OrganizationAdminMembers: () => null }));
jest.mock('./OrganizationDataCollectionCard', () => ({
  OrganizationDataCollectionCard: () => null,
}));
jest.mock('./SeatUsageCard', () => ({ SeatUsageCard: () => null }));
jest.mock('./KiloPassUsageCard', () => ({ KiloPassUsageCard: () => null }));
jest.mock('./SSOSignupCard', () => ({ SSOSignupCard: () => null }));
jest.mock('./OrganizationWelcomeHeader', () => ({ OrganizationWelcomeHeader: () => null }));
jest.mock('./NewOrganizationWelcomeHeader', () => ({
  NewOrganizationWelcomeHeader: () => null,
}));
jest.mock('./OrganizationTopupSuccessHeader', () => ({
  OrganizationTopupSuccessHeader: () => null,
}));
jest.mock('./OrganizationChildOrganizationsCard', () => ({
  OrganizationChildOrganizationsCard: () => null,
}));
jest.mock('./OrgActiveKiloclawsCard', () => ({ OrgActiveKiloclawsCard: () => null }));
jest.mock('./LockableContainer', () => ({
  LockableContainer: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/components/support/SupportCard', () => ({ SupportCard: () => null }));
jest.mock('./OrganizationProvidersAndModelsConfigurationCard', () => ({
  OrganizationProvidersAndModelsConfigurationCard: ({ readonly }: { readonly: boolean }) =>
    createElement('output', {
      'data-card': 'providers',
      'data-readonly': String(readonly),
    }),
}));
jest.mock('./OrganizationBrowserControlCard', () => ({
  OrganizationBrowserControlCard: ({ readonly }: { readonly: boolean }) =>
    createElement('output', {
      'data-card': 'browser',
      'data-readonly': String(readonly),
    }),
}));
jest.mock('./OrganizationLocalSessionSyncCard', () => ({
  OrganizationLocalSessionSyncCard: ({ readonly }: { readonly: boolean }) =>
    createElement('output', {
      'data-card': 'local-sync',
      'data-readonly': String(readonly),
    }),
}));
jest.mock('./OrganizationEmailPreferencesCard', () => ({
  OrganizationEmailPreferencesCard: () =>
    createElement('output', { 'data-card': 'email-preferences' }),
}));
jest.mock('./guardrails/OrganizationGuardrailsCard', () => ({
  OrganizationGuardrailsCard: () => createElement('output', { 'data-card': 'guardrails' }),
}));

const mockOrganization = {
  id: 'org_123',
  name: 'Acme Org',
  created_at: '2020-01-01T00:00:00.000Z',
  updated_at: '2020-01-01T00:00:00.000Z',
  microdollars_used: 0,
  total_microdollars_acquired: 0,
  next_credit_expiration_at: null,
  stripe_customer_id: null,
  auto_top_up_enabled: false,
  settings: { localSessionSync: true },
  seat_count: 0,
  require_seats: false,
  created_by_kilo_user_id: null,
  deleted_at: null,
  sso_domains: [],
  parent_organization_id: null,
  plan: 'enterprise',
  free_trial_end_at: null,
  company_domain: null,
  callerRole: 'member',
  members: [],
  childOrganizations: [],
  effectiveSsoPolicy: { required: false, source: null, domains: [], configurationError: false },
};

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationDashboard: typeof OrganizationDashboardComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationDashboard } = await import('./OrganizationDashboard'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsKiloAdmin = false;
  mockAssumedRole = null;
  mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });
});

function renderDashboard(role: OrganizationRole = 'member') {
  return renderToStaticMarkup(
    createElement(OrganizationDashboard, {
      organizationId: 'org_123',
      role,
      topupAmount: 0,
      isGuardrailsEnabled: true,
      showLocalSessionSync: true,
    })
  );
}

describe('OrganizationDashboard effective role gates', () => {
  it('keeps management controls read-only for a platform admin with a member role', () => {
    mockIsKiloAdmin = true;
    const html = renderDashboard('member');

    expect(html).toContain('data-card="providers" data-readonly="true"');
    expect(html).toContain('data-card="browser" data-readonly="true"');
    expect(html).toContain('data-card="local-sync" data-readonly="true"');
    expect(html).not.toContain('data-card="guardrails"');
    expect(html).not.toContain('data-card="email-preferences"');
  });

  it.each(['owner', 'admin'] as const)(
    'enables management controls for an effective %s role',
    role => {
      const html = renderDashboard(role);

      expect(html).toContain('data-card="providers" data-readonly="false"');
      expect(html).toContain('data-card="browser" data-readonly="false"');
      expect(html).toContain('data-card="local-sync" data-readonly="false"');
      expect(html).toContain('data-card="guardrails"');
      expect(html).toContain('data-card="email-preferences"');
    }
  );

  it('enables management controls for an assumed KILO ADMIN override', () => {
    mockAssumedRole = 'KILO ADMIN';
    const html = renderDashboard('member');

    expect(html).toContain('data-card="providers" data-readonly="false"');
    expect(html).toContain('data-card="browser" data-readonly="false"');
    expect(html).toContain('data-card="local-sync" data-readonly="false"');
    expect(html).toContain('data-card="guardrails"');
    expect(html).toContain('data-card="email-preferences"');
  });
});
