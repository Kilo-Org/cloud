import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockUseQuery = jest.fn();
const mockQueryOptions = jest.fn((_input, options) => ({
  queryKey: ['organizations', 'list'],
  ...(options ?? {}),
}));
const mockKFactoryQuery = jest.fn();

let mockUser:
  | { id?: string; google_user_email?: string; personal_account_disabled?: boolean }
  | undefined = {};
let mockPathname: string | null = '/profile';
let mockUrlOrganizationId: string | null | undefined = undefined;

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => ({ get: () => null }),
}));
jest.mock('@tanstack/react-query', () => ({
  QueryClientContext: React.createContext(undefined),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));
jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({ data: mockUser }),
}));
jest.mock('@/hooks/useUrlOrganizationId', () => ({
  useUrlOrganizationId: () => mockUrlOrganizationId,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({ organizations: { list: { queryOptions: mockQueryOptions } } }),
  useRawTRPCClient: () => ({ kfactory: { uiAccess: { query: mockKFactoryQuery } } }),
}));
jest.mock('@/components/ui/sidebar', () => ({
  Sidebar: (props: Record<string, unknown>) =>
    React.createElement('span', {
      'data-testid': 'sidebar-shell',
      'data-kfactory-leaked': String('kfactoryAvailable' in props),
    }),
  useSidebar: () => ({
    open: true,
    setOpenMobile: jest.fn(),
    setOpenTransient: jest.fn(),
  }),
}));
jest.mock('./PersonalAppSidebar', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) =>
    React.createElement('span', {
      'data-testid': 'personal-sidebar',
      'data-kfactory-available': String(props.kfactoryAvailable),
    }),
}));
jest.mock('./OrganizationAppSidebar', () => {
  const OrganizationAppSidebar = (props: { organizationId: string; kfactoryAvailable?: boolean }) =>
    React.createElement(
      'span',
      {
        'data-testid': 'org-sidebar',
        'data-kfactory-available': String(props.kfactoryAvailable),
      },
      props.organizationId
    );
  return { __esModule: true, default: OrganizationAppSidebar };
});

async function renderSidebar(kfactoryAvailable?: boolean, initialOrganizationId?: string | null) {
  const { default: AppSidebar } = await import('./AppSidebar');
  const props: Record<string, unknown> = {};
  if (kfactoryAvailable !== undefined) props.kfactoryAvailable = kfactoryAvailable;
  if (initialOrganizationId !== undefined) props.initialOrganizationId = initialOrganizationId;
  return renderToStaticMarkup(React.createElement(AppSidebar, props));
}

describe('AppSidebar /profile route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = '/profile';
    mockUrlOrganizationId = undefined;
    mockUser = { personal_account_disabled: true };
  });

  it('shows the neutral shell while default organizations are pending', async () => {
    mockUseQuery.mockReturnValue({ data: undefined, isPending: true });

    const html = await renderSidebar(true);

    expect(html).toContain('sidebar-shell');
    expect(html).toContain('data-kfactory-leaked="false"');
    expect(html).not.toContain('personal-sidebar');
    expect(mockQueryOptions).toHaveBeenCalled();
    const options = mockUseQuery.mock.lastCall?.[0];
    expect(options.enabled).toBe(true);
  });

  it('keeps a personal-account-disabled user in their default organization sidebar', async () => {
    mockUseQuery.mockReturnValue({
      data: [
        { organizationId: 'first-org', created_at: '2025-01-01T00:00:00.000Z' },
        { organizationId: 'second-org', created_at: '2024-01-01T00:00:00.000Z' },
      ],
      isPending: false,
    });

    const html = await renderSidebar(false);

    expect(html).toContain('org-sidebar');
    expect(html).toContain('data-kfactory-available="false"');
    expect(html).toContain('first-org');
    expect(html).not.toContain('second-org');
    expect(html).not.toContain('personal-sidebar');
  });

  it.each([
    { label: 'empty', result: { data: [], isPending: false } },
    {
      label: 'retryable error',
      result: {
        data: undefined,
        isPending: false,
        isError: true,
        error: new Error('503 Service Unavailable'),
      },
    },
    {
      label: 'non-retryable error',
      result: {
        data: undefined,
        isPending: false,
        isError: true,
        error: new Error('403 Forbidden'),
      },
    },
  ])(
    'falls back to the personal sidebar when organizations query is $label',
    async ({ result }) => {
      mockUseQuery.mockReturnValue(result);

      const html = await renderSidebar();

      expect(html).toContain('personal-sidebar');
      expect(html).not.toContain('org-sidebar');
    }
  );

  it.each([{ personal_account_disabled: false }, { personal_account_disabled: undefined }])(
    'keeps personal-account users on the personal sidebar for %j',
    async currentUser => {
      mockUser = currentUser;
      mockUseQuery.mockReturnValue({ data: [], isPending: false });

      const html = await renderSidebar();

      expect(html).toContain('personal-sidebar');
      expect(html).toContain('data-kfactory-available="false"');
      expect(mockUseQuery.mock.lastCall?.[0].enabled).toBe(false);
    }
  );

  it('forwards kfactoryAvailable=true to the personal sidebar', async () => {
    mockUser = { personal_account_disabled: false };
    mockUseQuery.mockReturnValue({ data: [], isPending: false });

    const html = await renderSidebar(true);

    expect(html).toContain('personal-sidebar');
    expect(html).toContain('data-kfactory-available="true"');
  });

  describe('footer route eligibility', () => {
    const defaultOrganizationsResult = {
      data: [{ organizationId: 'default-org', created_at: '2024-01-01T00:00:00.000Z' }],
      isPending: false,
    };

    beforeEach(() => {
      mockUser = {
        id: 'sidebar-user',
        google_user_email: 'sidebar-user@example.com',
        personal_account_disabled: true,
      };
      mockUseQuery.mockReturnValue(defaultOrganizationsResult);
    });

    it.each([
      '/profile',
      '/connected-accounts',
      '/connected-accounts/nested',
      '/account/sessions',
      '/data-exports',
    ])('keeps the organization sidebar on footer route %s', async route => {
      mockPathname = route;

      const html = await renderSidebar(false);

      expect(html).toContain('org-sidebar');
      expect(html).not.toContain('personal-sidebar');
    });

    it('does not treat /kfactory as a footer route and keeps the personal sidebar', async () => {
      mockPathname = '/kfactory';
      mockUseQuery.mockReturnValue(defaultOrganizationsResult);

      const html = await renderSidebar(true);

      expect(html).toContain('personal-sidebar');
      expect(html).toContain('data-kfactory-available="true"');
      expect(html).not.toContain('org-sidebar');
    });

    it('falls back to the personal sidebar on routes not linked from the footer', async () => {
      mockPathname = '/not-a-footer-route';
      mockUseQuery.mockReturnValue(defaultOrganizationsResult);

      const html = await renderSidebar(true);

      expect(html).toContain('personal-sidebar');
      expect(html).not.toContain('org-sidebar');
    });
  });
});

describe('AppSidebar not-found organization fallback', () => {
  const initialOrganizationId = '00000000-0000-4000-8000-000000000001';
  const urlOrganizationId = '00000000-0000-4000-8000-000000000002';

  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { personal_account_disabled: false };
    mockUrlOrganizationId = undefined;
    mockPathname = '/profile';
    mockUseQuery.mockReturnValue({ data: [], isPending: false });
  });

  it('keeps the organization sidebar on /_not-found using initialOrganizationId', async () => {
    mockPathname = '/_not-found';

    const html = await renderSidebar(false, initialOrganizationId);

    expect(html).toContain('org-sidebar');
    expect(html).toContain(initialOrganizationId);
    expect(html).not.toContain('personal-sidebar');
  });

  it('keeps the organization sidebar when usePathname returns null during a not-found render', async () => {
    mockPathname = null;

    const html = await renderSidebar(false, initialOrganizationId);

    expect(html).toContain('org-sidebar');
    expect(html).toContain(initialOrganizationId);
    expect(html).not.toContain('personal-sidebar');
  });

  it('does not reuse initialOrganizationId on a real personal route', async () => {
    mockPathname = '/profile';

    const html = await renderSidebar(false, initialOrganizationId);

    expect(html).toContain('personal-sidebar');
    expect(html).not.toContain('org-sidebar');
  });

  it('prefers the URL organization id over initialOrganizationId', async () => {
    mockPathname = `/organizations/${urlOrganizationId}/byok`;
    mockUrlOrganizationId = urlOrganizationId;

    const html = await renderSidebar(false, initialOrganizationId);

    expect(html).toContain('org-sidebar');
    expect(html).toContain(urlOrganizationId);
    expect(html).not.toContain(initialOrganizationId);
  });
});
