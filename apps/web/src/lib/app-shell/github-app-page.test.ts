import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Organization } from '@kilocode/db/schema';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as GuardsModule from '@/lib/app-shell/guards';
import type * as PageModule from '@/app/(app-shell)/app-shell/github-app/page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: jest.fn(),
}));
jest.mock('@/lib/app-shell/guards', () => ({
  loadAppShellOrganization: jest.fn(),
  readSearchParam: (
    search: Record<string, string | string[] | undefined>,
    key: string
  ): string | undefined => {
    const value = search[key];
    return Array.isArray(value) ? value[0] : value;
  },
}));
jest.mock('@/components/integrations/GitHubIntegrationDetails', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    GitHubIntegrationDetails: (props: Record<string, unknown>) =>
      ReactActual.createElement('output', {
        'data-integration': 'github',
        'data-organization-id': String(props.organizationId ?? ''),
        'data-from-app': String(props.fromApp),
      }),
  };
});
jest.mock('@/app/(app-shell)/app-shell/components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({
      kind,
      title,
      description,
    }: {
      kind: string;
      title: string;
      description: string;
    }) => ReactActual.createElement('output', { 'data-outcome': kind }, `${title}: ${description}`),
  };
});

const { requireAppShellUser } = jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { loadAppShellOrganization } =
  jest.requireMock<typeof GuardsModule>('@/lib/app-shell/guards');
const AppShellGitHubAppPage = jest.requireActual<typeof PageModule>(
  '@/app/(app-shell)/app-shell/github-app/page'
).default;

const mockRequireAppShellUser = jest.mocked(requireAppShellUser);
const mockLoadOrganization = jest.mocked(loadAppShellOrganization);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const USER = shellUser(USER_ID);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

async function renderPage(search: Record<string, string | string[] | undefined> = {}) {
  return renderToStaticMarkup(
    await AppShellGitHubAppPage({ searchParams: Promise.resolve(search) })
  );
}

function organizationFor(role: 'owner' | 'admin' | 'member') {
  return {
    organization: {
      id: ORGANIZATION_ID,
      name: 'Acme',
      parent_organization_id: null,
      settings: {},
    } as unknown as Organization,
    role,
  };
}

beforeEach(() => {
  mockRequireAppShellUser.mockReset();
  mockLoadOrganization.mockReset();
  mockRequireAppShellUser.mockResolvedValue(USER);
  mockLoadOrganization.mockResolvedValue(organizationFor('owner'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellGitHubAppPage', () => {
  it.each([
    {
      label: 'success',
      outcomeParams: { github_install: 'success' },
      expectedTitle: 'GitHub App installed',
    },
    {
      label: 'pending approval',
      outcomeParams: { github_pending_approval: 'true' },
      expectedTitle: 'Awaiting admin approval',
    },
    {
      label: 'error',
      outcomeParams: { error: 'installation_failed' },
      expectedTitle: 'Installation failed',
    },
  ])(
    'renders the $label outcome without loading organization membership',
    async ({ outcomeParams, expectedTitle }) => {
      const html = await renderPage({ ...outcomeParams, organizationId: ORGANIZATION_ID });

      expect(html).toContain(expectedTitle);
      expect(mockLoadOrganization).not.toHaveBeenCalled();
    }
  );

  it('loads and validates organization membership before the role gate and install UI', async () => {
    const html = await renderPage({ organizationId: ORGANIZATION_ID });

    expect(mockLoadOrganization).toHaveBeenCalledWith(USER, ORGANIZATION_ID);
    expect(html).toContain('Connect GitHub');
    expect(html).toContain('data-integration="github"');
  });

  it('refuses members who cannot manage the organization after loading membership', async () => {
    mockLoadOrganization.mockResolvedValue(organizationFor('member'));

    const html = await renderPage({ organizationId: ORGANIZATION_ID });

    expect(mockLoadOrganization).toHaveBeenCalledWith(USER, ORGANIZATION_ID);
    expect(html).toContain('Ask an organization owner or admin');
    expect(html).not.toContain('data-integration="github"');
  });

  it('shows the session-ended outcome for signed-out users', async () => {
    mockRequireAppShellUser.mockResolvedValue(null);

    const html = await renderPage({ organizationId: ORGANIZATION_ID });

    expect(html).toContain('This page&#x27;s session has ended.');
    expect(mockLoadOrganization).not.toHaveBeenCalled();
  });

  it('shows the no-access outcome when the organization is invalid or inaccessible', async () => {
    mockLoadOrganization.mockResolvedValue(null);

    const html = await renderPage({ organizationId: 'not-a-member-org' });

    expect(mockLoadOrganization).toHaveBeenCalledWith(USER, 'not-a-member-org');
    expect(html).toContain('No access to this organization');
    expect(html).not.toContain('data-integration="github"');
  });
});
