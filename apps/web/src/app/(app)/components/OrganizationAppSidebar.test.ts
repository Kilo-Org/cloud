import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockUseOrganizationWithMembers = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({ data: { is_admin: false }, isLoading: false }),
}));
jest.mock('next/navigation', () => ({ usePathname: () => '/organizations/test-org' }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ isAdmin: false }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({
    assumedRole: null,
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => mockUseOrganizationWithMembers(),
}));
jest.mock('@/hooks/useOrgKiloClaw', () => ({
  useOrgKiloClawNavState: () => ({ isSuccess: false }),
}));
jest.mock('@/components/ui/sidebar', () => {
  const Content = ({ children }: { children: React.ReactNode }) => children;
  return {
    Sidebar: Content,
    SidebarContent: Content,
    SidebarHeader: Content,
    SidebarRail: () => null,
  };
});
jest.mock('@/components/HeaderLogo', () => () => null);
jest.mock('./OrganizationSwitcher', () => () => null);
jest.mock('./SidebarUserFooter', () => () => null);
jest.mock('./SidebarMenuList', () => ({
  __esModule: true,
  default: ({ items }: { items: Array<{ title: string; url: string }> }) =>
    items.map(item => React.createElement('a', { key: item.url, href: item.url }, item.title)),
}));

function renderSidebar(OrganizationAppSidebar: React.ComponentType<{ organizationId: string }>) {
  return renderToStaticMarkup(
    React.createElement(OrganizationAppSidebar, { organizationId: 'test-org' })
  );
}

describe('OrganizationAppSidebar Request Logs entry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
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
});
