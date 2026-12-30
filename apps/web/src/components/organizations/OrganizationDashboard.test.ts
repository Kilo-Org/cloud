import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationDashboard as OrganizationDashboardComponent } from './OrganizationDashboard';
import type { InitialSsoConfig } from './SSOSignupCard';

const mockUseOrganizationWithMembers = jest.fn();
const mockUseQuery = jest.fn((_options: unknown) => ({ data: [], isError: false }));
const mockSSOSignupCard = jest.fn((_props: unknown) => null);
const mockDeferredSSOSignupCard = jest.fn((_props: unknown) => null);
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
  useQuery: (options: unknown) => mockUseQuery(options),
}));
jest.mock('./OrganizationPageHeader', () => ({ OrganizationPageHeader: () => null }));
jest.mock('./OrganizationInfoCard', () => ({ OrganizationInfoCard: () => null }));
jest.mock('./OrganizationMembersCard', () => ({ OrganizationAdminMembers: () => null }));
jest.mock('./OrganizationDataCollectionCard', () => ({
  OrganizationDataCollectionCard: () => createElement('output', { 'data-card': 'data-collection' }),
}));
jest.mock('./SeatUsageCard', () => ({ SeatUsageCard: () => null }));
jest.mock('./KiloPassUsageCard', () => ({
  KiloPassUsageCard: () => createElement('output', { 'data-card': 'kilopass' }),
}));
jest.mock('./SSOSignupCard', () => ({
  SSOSignupCard: (props: unknown) => mockSSOSignupCard(props),
  DeferredSSOSignupCard: (props: unknown) => mockDeferredSSOSignupCard(props),
}));
jest.mock('./OrganizationWelcomeHeader', () => ({
  OrganizationWelcomeHeader: ({
    organizationName,
    onDismiss,
  }: {
    organizationName: string;
    onDismiss: () => void;
  }) =>
    createElement(
      'div',
      { 'data-banner': 'welcome' },
      organizationName,
      createElement('button', { 'data-action': 'dismiss', onClick: onDismiss }, 'Dismiss')
    ),
}));
jest.mock('./NewOrganizationWelcomeHeader', () => ({
  NewOrganizationWelcomeHeader: ({
    organizationId,
    organizationName,
    plan,
    onDismiss,
  }: {
    organizationId: string;
    organizationName: string;
    plan: string;
    onDismiss: () => void;
  }) =>
    createElement(
      'div',
      { 'data-banner': 'new-org', 'data-organization-id': organizationId, 'data-plan': plan },
      organizationName,
      createElement('button', { 'data-action': 'dismiss', onClick: onDismiss }, 'Dismiss')
    ),
}));
jest.mock('./OrganizationTopupSuccessHeader', () => ({
  OrganizationTopupSuccessHeader: ({
    organizationId,
    amountUsd,
    topupTransactionId,
    onDismiss,
  }: {
    organizationId: string;
    amountUsd: string;
    topupTransactionId?: string;
    onDismiss: () => void;
  }) =>
    createElement(
      'div',
      {
        'data-banner': 'topup',
        'data-organization-id': organizationId,
        'data-amount': amountUsd,
        'data-transaction-id': topupTransactionId,
      },
      createElement('button', { 'data-action': 'dismiss', onClick: onDismiss }, 'Dismiss')
    ),
}));
jest.mock('./OrganizationChildOrganizationsCard', () => ({
  OrganizationChildOrganizationsCardView: ({
    organizationId,
    childOrganizations,
    isLoading,
  }: {
    organizationId: string;
    childOrganizations: { id: string; name: string }[];
    isLoading: boolean;
  }) =>
    createElement(
      'output',
      {
        'data-card': 'child-organizations',
        'data-organization-id': organizationId,
        'data-loading': String(isLoading),
      },
      ...childOrganizations.map(child =>
        createElement('span', { key: child.id, 'data-child-id': child.id }, child.name)
      )
    ),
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

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function createLocalStorage() {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const localStorage = createLocalStorage();
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    localStorage,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('OrganizationDashboard test root missing');
  return {
    container: container as HTMLElement,
    localStorage,
    cleanup: () => {
      previous.forEach((value, name) => {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      });
    },
  };
}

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

type DashboardRenderProps = {
  organizationId?: string;
  topupAmount?: number;
  topupTransactionId?: string;
  plan?: 'enterprise' | 'teams';
  parentOrganizationId?: string | null;
  ssoConfigPromise?: Promise<InitialSsoConfig | undefined>;
};

function dashboardElement(role: OrganizationRole = 'member', props: DashboardRenderProps = {}) {
  const { organizationId = 'org_123', topupAmount = 0, ...rest } = props;
  return createElement(OrganizationDashboard, {
    organizationId,
    role,
    topupAmount,
    isGuardrailsEnabled: true,
    showLocalSessionSync: true,
    ...rest,
  });
}

function renderDashboard(role: OrganizationRole = 'member', props: DashboardRenderProps = {}) {
  return renderToStaticMarkup(dashboardElement(role, props));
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

  it('keeps billing panels role-gated for a platform admin with a member role', () => {
    mockIsKiloAdmin = true;
    const html = renderDashboard('member');

    expect(html).not.toContain('data-card="child-organizations"');
    expect(html).not.toContain('data-card="kilopass"');
    expect(mockUseQuery).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('hides billing panels while role-testing a member', () => {
    mockIsKiloAdmin = true;
    mockAssumedRole = 'member';
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { ...mockOrganization, callerRole: 'owner' },
    });
    const html = renderDashboard('owner');

    expect(html).not.toContain('data-card="child-organizations"');
    expect(html).not.toContain('data-card="kilopass"');
  });

  it.each(['owner', 'admin'] as const)(
    'enables management controls for an effective %s role',
    role => {
      mockUseOrganizationWithMembers.mockReturnValue({
        data: { ...mockOrganization, callerRole: role },
      });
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

  it('uses the live caller role from the organization query over a stale server role prop', () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { ...mockOrganization, callerRole: 'member' },
    });

    const html = renderDashboard('owner');

    expect(html).toContain('data-card="providers" data-readonly="true"');
    expect(html).toContain('data-card="browser" data-readonly="true"');
    expect(html).toContain('data-card="local-sync" data-readonly="true"');
    expect(html).not.toContain('data-card="guardrails"');
    expect(html).not.toContain('data-card="email-preferences"');
    expect(html).not.toContain('data-card="child-organizations"');
    expect(html).not.toContain('data-card="kilopass"');
    expect(mockUseQuery).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});

describe('OrganizationDashboard server-provided organization metadata', () => {
  it('mounts query-owning cards while organization data is pending', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    const html = renderDashboard('owner', {
      plan: 'enterprise',
      parentOrganizationId: null,
    });

    expect(html).toContain('data-card="child-organizations" data-organization-id="org_123"');
    expect(html).toContain('data-loading="true"');
    expect(html).toContain('data-card="providers" data-readonly="false"');
    expect(html).toContain('data-card="kilopass"');
  });

  it('stops showing loading when the organization metadata request fails', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined, isError: true });

    const html = renderDashboard('owner', {
      plan: 'enterprise',
      parentOrganizationId: null,
    });

    expect(html).toContain('data-card="child-organizations" data-organization-id="org_123"');
    expect(html).toContain('data-loading="false"');
  });

  it('renders the child organizations from the organization metadata response', () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: {
        ...mockOrganization,
        callerRole: 'owner',
        childOrganizations: [
          { id: 'child_alpha', name: 'Child Alpha' },
          { id: 'child_beta', name: 'Child Beta' },
        ],
      },
    });

    const html = renderDashboard('owner');

    expect(html).toContain('data-loading="false"');
    expect(html).toContain('data-child-id="child_alpha"');
    expect(html).toContain('data-child-id="child_beta"');
    expect(html).toContain('Child Alpha');
    expect(html).toContain('Child Beta');
  });

  it('does not mount child or kilopass cards for sub-organizations while pending', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    const html = renderDashboard('owner', {
      plan: 'enterprise',
      parentOrganizationId: 'org_parent',
    });

    expect(html).not.toContain('data-card="child-organizations"');
    expect(html).not.toContain('data-card="kilopass"');
    expect(html).toContain('data-card="providers" data-readonly="false"');
  });

  it('renders the data collection card for teams plans while pending', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    const html = renderDashboard('owner', {
      plan: 'teams',
      parentOrganizationId: null,
    });

    expect(html).toContain('data-card="data-collection"');
    expect(html).not.toContain('data-card="providers"');
  });

  it('isolates the server SSO status promise in a deferred card boundary', () => {
    const organization = { ...mockOrganization, callerRole: 'owner' as const };
    mockUseOrganizationWithMembers.mockReturnValue({ data: organization });
    const ssoConfigPromise = Promise.resolve<InitialSsoConfig | undefined>({
      kind: 'status',
      isDomainVerified: true,
      hasConnection: true,
      domain: 'example.test',
    });

    renderDashboard('owner', { ssoConfigPromise });

    expect(mockDeferredSSOSignupCard).toHaveBeenCalledWith(
      expect.objectContaining({
        organization,
        role: 'owner',
        initialSsoConfigPromise: ssoConfigPromise,
      })
    );
    expect(mockSSOSignupCard).not.toHaveBeenCalled();
  });

  it('renders the SSO card directly when no server SSO promise is provided', () => {
    const organization = { ...mockOrganization, callerRole: 'owner' as const };
    mockUseOrganizationWithMembers.mockReturnValue({ data: organization });

    renderDashboard('owner');

    expect(mockSSOSignupCard).toHaveBeenCalledWith(
      expect.objectContaining({
        organization,
        role: 'owner',
      })
    );
    expect(mockDeferredSSOSignupCard).not.toHaveBeenCalled();
  });

  it('falls back to organization data gating when metadata props are omitted', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    const pendingHtml = renderDashboard('owner');
    expect(pendingHtml).not.toContain('data-card="child-organizations"');
    expect(pendingHtml).not.toContain('data-card="providers"');
    expect(pendingHtml).not.toContain('data-card="kilopass"');

    mockUseOrganizationWithMembers.mockReturnValue({
      data: { ...mockOrganization, callerRole: 'owner' },
    });
    const loadedHtml = renderDashboard('owner');
    expect(loadedHtml).toContain('data-card="child-organizations"');
    expect(loadedHtml).toContain('data-card="providers" data-readonly="false"');
    expect(loadedHtml).toContain('data-card="kilopass"');
  });
});

describe('OrganizationDashboard banner visibility', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;
  let storage: ReturnType<typeof createLocalStorage>;

  beforeEach(() => {
    const dom = installDom();
    container = dom.container;
    storage = dom.localStorage;
    cleanup = dom.cleanup;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function recentOrganization(
    overrides: Partial<Omit<typeof mockOrganization, 'settings'>> & {
      settings?: typeof mockOrganization.settings & { is_sales_demo?: boolean };
    } = {}
  ) {
    return {
      ...mockOrganization,
      created_at: new Date().toISOString(),
      ...overrides,
    };
  }

  async function mountDashboard(
    role: OrganizationRole = 'member',
    props: DashboardRenderProps = {}
  ) {
    if (!root) root = createRoot(container);
    await act(async () => {
      root?.render(dashboardElement(role, props));
    });
  }

  function findBanner(name: string) {
    return container.querySelector(`[data-banner="${name}"]`);
  }

  async function dismissBanner(name: string) {
    const button = container.querySelector<HTMLButtonElement>(`[data-banner="${name}"] button`);
    expect(button).not.toBeNull();
    await act(async () => {
      button?.click();
    });
  }

  it('recomputes the sole welcome header when the effective role changes', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: recentOrganization({ callerRole: 'owner' }),
    });

    await mountDashboard('owner');
    expect(findBanner('new-org')).not.toBeNull();
    expect(findBanner('welcome')).toBeNull();

    mockUseOrganizationWithMembers.mockReturnValue({
      data: recentOrganization({ callerRole: 'member' }),
    });
    await mountDashboard('member');
    expect(findBanner('new-org')).toBeNull();
    expect(findBanner('welcome')).not.toBeNull();
    expect(
      container.querySelectorAll('[data-banner="welcome"], [data-banner="new-org"]').length
    ).toBe(1);
  });

  it('recomputes welcome visibility when organization id and metadata change', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: recentOrganization() });
    await mountDashboard('member', { organizationId: 'org_123' });
    expect(findBanner('welcome')).not.toBeNull();

    mockUseOrganizationWithMembers.mockReturnValue({
      data: {
        ...mockOrganization,
        id: 'org_456',
        callerRole: 'owner',
        created_at: '2020-01-01T00:00:00.000Z',
      },
    });
    await mountDashboard('owner', { organizationId: 'org_456' });
    expect(findBanner('welcome')).toBeNull();
    expect(findBanner('new-org')).toBeNull();
  });

  it('hides welcome headers for sales-demo organizations', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: recentOrganization({ settings: { localSessionSync: true, is_sales_demo: true } }),
    });

    await mountDashboard('member');
    expect(findBanner('welcome')).toBeNull();

    await mountDashboard('owner');
    expect(findBanner('new-org')).toBeNull();
  });

  it('persists welcome dismissal per organization across role and data updates', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: recentOrganization() });
    await mountDashboard('member', { organizationId: 'org_123' });
    expect(findBanner('welcome')).not.toBeNull();

    await dismissBanner('welcome');
    expect(findBanner('welcome')).toBeNull();
    expect(JSON.parse(storage.getItem('org-welcome-banner-dismissed') ?? '[]')).toEqual([
      'org_123',
    ]);

    await mountDashboard('owner', { organizationId: 'org_123' });
    expect(findBanner('new-org')).toBeNull();
    expect(findBanner('welcome')).toBeNull();

    mockUseOrganizationWithMembers.mockReturnValue({
      data: recentOrganization({ id: 'org_456', name: 'Beta Org' }),
    });
    await mountDashboard('member', { organizationId: 'org_456' });
    expect(findBanner('welcome')).not.toBeNull();
    expect(JSON.parse(storage.getItem('org-welcome-banner-dismissed') ?? '[]')).toEqual([
      'org_123',
    ]);
  });

  it('respects existing persisted welcome dismissals on mount', async () => {
    storage.setItem('org-welcome-banner-dismissed', JSON.stringify(['org_123']));
    mockUseOrganizationWithMembers.mockReturnValue({ data: recentOrganization() });

    await mountDashboard('member', { organizationId: 'org_123' });
    expect(findBanner('welcome')).toBeNull();

    await mountDashboard('member', { organizationId: 'org_456' });
    expect(findBanner('welcome')).not.toBeNull();
  });

  it('recomputes and scopes top-up dismissal to the current organization and amount', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });

    await mountDashboard('member', { organizationId: 'org_123', topupAmount: 25 });
    expect(findBanner('topup')?.getAttribute('data-amount')).toBe('25');

    await mountDashboard('member', { organizationId: 'org_123', topupAmount: 50 });
    expect(findBanner('topup')?.getAttribute('data-amount')).toBe('50');

    await dismissBanner('topup');
    expect(findBanner('topup')).toBeNull();

    await mountDashboard('member', { organizationId: 'org_123', topupAmount: 50 });
    expect(findBanner('topup')).toBeNull();

    await mountDashboard('member', { organizationId: 'org_456', topupAmount: 50 });
    expect(findBanner('topup')?.getAttribute('data-organization-id')).toBe('org_456');

    await mountDashboard('member', { organizationId: 'org_123', topupAmount: 50 });
    expect(findBanner('topup')).toBeNull();

    await mountDashboard('member', { organizationId: 'org_123', topupAmount: 75 });
    expect(findBanner('topup')?.getAttribute('data-amount')).toBe('75');

    await mountDashboard('member', { organizationId: 'org_456', topupAmount: 75 });
    expect(findBanner('topup')?.getAttribute('data-organization-id')).toBe('org_456');

    await mountDashboard('member', { organizationId: 'org_456', topupAmount: 0 });
    expect(findBanner('topup')).toBeNull();
  });

  it('shows and scopes a transaction-only top-up banner by transaction id', async () => {
    const transactionId = '00000000-0000-4000-8000-000000000001';
    mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });

    await mountDashboard('member', {
      organizationId: 'org_123',
      topupTransactionId: transactionId,
    });
    expect(findBanner('topup')?.getAttribute('data-transaction-id')).toBe(transactionId);

    await dismissBanner('topup');
    expect(findBanner('topup')).toBeNull();

    await mountDashboard('member', {
      organizationId: 'org_123',
      topupTransactionId: '00000000-0000-4000-8000-000000000002',
    });
    expect(findBanner('topup')?.getAttribute('data-transaction-id')).toBe(
      '00000000-0000-4000-8000-000000000002'
    );
  });
});
