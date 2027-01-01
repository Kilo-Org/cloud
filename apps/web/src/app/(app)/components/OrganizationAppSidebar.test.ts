import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockUseOrganizationWithMembers = jest.fn();
const mockUseQuery = jest.fn();
const mockKFactoryQuery = jest.fn();
let mockIsKiloAdmin = false;
let mockAssumedRole: 'owner' | 'admin' | 'member' | 'billing_manager' | 'KILO ADMIN' | null = null;
let mockKiloClawNavState: {
  isSuccess: boolean;
  data?: { hasActiveInstance: boolean; hasCurrentSubscription: boolean };
} = { isSuccess: false };

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@tanstack/react-query', () => ({
  QueryClientContext: React.createContext(undefined),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({ kfactory: { uiAccess: { query: mockKFactoryQuery } } }),
}));
jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({
    data: {
      id: 'org-sidebar-user',
      google_user_email: 'org-sidebar@example.com',
      is_admin: false,
    },
    isLoading: false,
  }),
}));
jest.mock('next/navigation', () => ({ usePathname: () => '/organizations/test-org' }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ isAdmin: mockIsKiloAdmin }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({
    assumedRole: mockAssumedRole,
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => mockUseOrganizationWithMembers(),
}));
jest.mock('@/hooks/useOrgKiloClaw', () => ({
  useOrgKiloClawNavState: () => mockKiloClawNavState,
}));
jest.mock('@/components/ui/sidebar', () => {
  const Content = ({ children }: { children: React.ReactNode }) => children;
  return {
    Sidebar: (props: Record<string, unknown> & { children: React.ReactNode }) =>
      React.createElement(
        'div',
        { 'data-kfactory-leaked': String('kfactoryAvailable' in props) },
        props.children
      ),
    SidebarContent: Content,
    SidebarHeader: Content,
    SidebarRail: () => null,
  };
});
jest.mock('@/components/HeaderLogo', () => () => null);
jest.mock('./OrganizationSwitcher', () => () => null);
jest.mock('./SidebarUserFooter', () => ({
  __esModule: true,
  default: (props: { kfactoryAvailable?: boolean }) =>
    React.createElement('span', {
      'data-testid': 'sidebar-footer',
      'data-kfactory-available': String(props.kfactoryAvailable),
    }),
}));
jest.mock('./SidebarMenuList', () => ({
  __esModule: true,
  default: ({ items }: { items: Array<{ title: string; url: string }> }) =>
    items.map(item => React.createElement('a', { key: item.url, href: item.url }, item.title)),
}));

function renderSidebar(
  OrganizationAppSidebar: React.ComponentType<{
    organizationId: string;
    kfactoryAvailable?: boolean;
  }>,
  kfactoryAvailable?: boolean
) {
  return renderToStaticMarkup(
    React.createElement(
      OrganizationAppSidebar,
      kfactoryAvailable === undefined
        ? { organizationId: 'test-org' }
        : { organizationId: 'test-org', kfactoryAvailable }
    )
  );
}

describe('OrganizationAppSidebar Request Logs entry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsKiloAdmin = false;
    mockAssumedRole = null;
    mockKiloClawNavState = { isSuccess: false };
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: false },
    });
  });

  it.each([
    { role: 'owner', canView: true },
    { role: 'admin', canView: true },
    { role: 'billing_manager', canView: true },
    { role: 'member', canView: false },
  ] as const)('shows the entry to $role only when authorized', async ({ role, canView }) => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: role } });

    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderSidebar(OrganizationAppSidebar);

    expect(html.includes('/organizations/test-org/request-logs')).toBe(canView);
  });

  it.each(['owner', 'admin', 'billing_manager', 'member'] as const)(
    'shows the Bring Your Own Key entry to $role',
    async role => {
      mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: role } });

      const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
      const html = renderSidebar(OrganizationAppSidebar);

      expect(html).toContain('/organizations/test-org/byok');
    }
  );

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'links Teams %s to Auto routing instead of Model Access',
    async role => {
      mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: role, plan: 'teams' } });

      const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
      const html = renderSidebar(OrganizationAppSidebar);

      expect(html).toContain(
        'href="/organizations/test-org/providers-and-models">Auto routing</a>'
      );
      expect(html).not.toContain('Model Access');
      expect(html).not.toContain('/organizations/test-org/audit-logs');
    }
  );

  it('keeps owner-level links tied to the effective organization role for platform admins', async () => {
    mockIsKiloAdmin = true;
    mockUseOrganizationWithMembers.mockReturnValue({
      data: {
        callerRole: 'member',
        plan: 'enterprise',
        parent_organization_id: null,
      },
    });

    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderSidebar(OrganizationAppSidebar);

    expect(html).not.toContain('/organizations/test-org/request-logs');
    expect(html).not.toContain('/organizations/test-org/sub-organizations');
    expect(html).not.toContain('/organizations/test-org/subscriptions');
    expect(html).not.toContain('/organizations/test-org/service-accounts');
    expect(html).not.toContain('/organizations/test-org/providers-and-models');
    expect(html).not.toContain('/organizations/test-org/audit-logs');
    expect(html).not.toContain('/organizations/test-org/payment-details');
  });

  it.each([false, true])(
    'uses kfactoryAvailable=%s for the sidebar link without forwarding it to the footer or DOM props',
    async kfactoryAvailable => {
      mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: 'owner' } });

      const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
      const html = renderSidebar(OrganizationAppSidebar, kfactoryAvailable);

      expect(html).toContain('data-kfactory-available="undefined"');
      expect(html).toContain('data-kfactory-leaked="false"');
      expect(html).not.toContain('>KFactory</a>');
    }
  );

  it.each([
    {
      label: 'active-instance subscription',
      data: { hasActiveInstance: true, hasCurrentSubscription: true },
      showsEntry: true,
    },
    {
      label: 'subscription without an active instance',
      data: { hasActiveInstance: false, hasCurrentSubscription: true },
      showsEntry: false,
    },
  ])(
    'shows the KiloClaw entry for an $label only when an instance is active',
    async ({ data, showsEntry }) => {
      mockKiloClawNavState = { isSuccess: true, data };
      mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: 'owner' } });

      const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
      const html = renderSidebar(OrganizationAppSidebar);

      expect(html.includes('>KiloClaw<')).toBe(showsEntry);
    }
  );

  it('defaults kfactoryAvailable to false for the sidebar link and footer', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: 'owner' } });

    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderSidebar(OrganizationAppSidebar);

    expect(html).toContain('data-kfactory-available="undefined"');
    expect(html).toContain('data-kfactory-leaked="false"');
    expect(html).not.toContain('>KFactory</a>');
  });

  it('renders workspace context label and replaces Account items with loading skeleton while organization data loads', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined, isLoading: true });

    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderSidebar(OrganizationAppSidebar);

    expect(html).toContain('Organization workspace');
    expect(html).toContain('role="status"');
    expect(html).toContain('Loading account navigation');
    expect(html).not.toContain('/organizations/test-org/subscriptions');
    expect(html).not.toContain('/organizations/test-org/integrations');
    expect(html).not.toContain('/organizations/test-org/byok');
  });

  it('omits the account loading status once organization data has loaded', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { callerRole: 'owner', plan: 'teams' },
      isLoading: false,
    });

    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderSidebar(OrganizationAppSidebar);

    expect(html).toContain('Organization workspace');
    expect(html).not.toContain('Loading account navigation');
  });

  it('keeps owner-level links for an assumed KILO ADMIN override', async () => {
    mockAssumedRole = 'KILO ADMIN';
    mockUseOrganizationWithMembers.mockReturnValue({
      data: {
        callerRole: 'member',
        plan: 'enterprise',
        parent_organization_id: null,
      },
    });

    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderSidebar(OrganizationAppSidebar);

    expect(html).toContain('/organizations/test-org/request-logs');
    expect(html).toContain('/organizations/test-org/subscriptions');
    expect(html).toContain('/organizations/test-org/service-accounts');
    expect(html).toContain('href="/organizations/test-org/providers-and-models">Model Access</a>');
    expect(html).toContain('/organizations/test-org/audit-logs');
    expect(html).toContain('/organizations/test-org/payment-details');
  });

  it.each([
    { role: 'owner', canViewAuditLogs: true },
    { role: 'admin', canViewAuditLogs: false },
    { role: 'billing_manager', canViewAuditLogs: false },
    { role: 'member', canViewAuditLogs: false },
  ] as const)(
    'shows the enterprise Audit Logs link to $role only when owner',
    async ({ role, canViewAuditLogs }) => {
      mockUseOrganizationWithMembers.mockReturnValue({
        data: { callerRole: role, plan: 'enterprise' },
      });

      const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
      const html = renderSidebar(OrganizationAppSidebar);

      expect(html.includes('/organizations/test-org/audit-logs')).toBe(canViewAuditLogs);
    }
  );
});

describe('OrganizationAppSidebar KFactory workspace link', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';

  function kfactoryOptions() {
    return mockUseQuery.mock.calls
      .map(
        call =>
          call[0] as {
            queryKey?: unknown[];
            enabled?: boolean;
            queryFn?: (args: { signal: AbortSignal }) => Promise<unknown>;
          }
      )
      .filter(options => options?.queryKey?.[0] === 'kfactory')
      .at(-1);
  }

  function renderOrgKFactory(
    OrganizationAppSidebar: React.ComponentType<{
      organizationId: string;
      kfactoryAvailable?: boolean;
    }>
  ) {
    return renderToStaticMarkup(
      React.createElement(OrganizationAppSidebar, {
        organizationId,
        kfactoryAvailable: true,
      })
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsKiloAdmin = false;
    mockAssumedRole = 'member';
    mockKiloClawNavState = { isSuccess: false };
    mockUseOrganizationWithMembers.mockReturnValue({
      organizationId,
      callerRole: 'member',
      created_at: '2024-01-01T00:00:00.000Z',
    });
    mockKFactoryQuery.mockResolvedValue({
      enabled: true,
      email: 'org-sidebar@example.com',
    });
  });

  it('puts one KFactory link after Cloud Agent with the organization route and partitioned cache key', async () => {
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: 'org-sidebar@example.com' },
    });
    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderOrgKFactory(OrganizationAppSidebar);

    expect(html).toContain('href="/organizations/11111111-1111-4111-8111-111111111111/kfactory"');
    expect(html.match(/>KFactory<\/a>/g)).toHaveLength(1);
    const order = [...html.matchAll(/>(Cloud Agent|KFactory)<\/a>/g)].map(match => match[1]);
    expect(order).toEqual(['Cloud Agent', 'KFactory']);
    const options = kfactoryOptions();
    expect(options?.queryKey).toEqual([
      'kfactory',
      'uiAccess',
      'org-sidebar-user',
      'org-sidebar@example.com',
      organizationId,
    ]);
    expect(options?.enabled).toBe(true);
    const signal = new AbortController().signal;
    if (!options?.queryFn) throw new Error('Missing KFactory query function');
    await options.queryFn({ signal });
    expect(mockKFactoryQuery).toHaveBeenCalledWith({ organizationId }, { signal });
  });

  it('hides the KFactory link when the server denies organization membership or the grant', async () => {
    mockUseQuery.mockReturnValue({ isSuccess: true, data: { enabled: false } });
    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderOrgKFactory(OrganizationAppSidebar);

    expect(html).not.toContain('KFactory');
    expect(html).toContain('Cloud Agent');
  });

  it('hides the KFactory link and does not query when KFactory is unavailable', async () => {
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: 'org-sidebar@example.com' },
    });
    const { default: OrganizationAppSidebar } = await import('./OrganizationAppSidebar');
    const html = renderToStaticMarkup(
      React.createElement(OrganizationAppSidebar, {
        organizationId,
        kfactoryAvailable: false,
      })
    );

    expect(html).not.toContain('KFactory');
    expect(kfactoryOptions()?.enabled).toBe(false);
  });
});
