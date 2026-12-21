import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as InstallStartModule from '@/lib/integrations/github/install-start';
import type * as AppShellFlowModule from '@/lib/integrations/oauth/app-shell-flow';
import type * as StartRouteModule from './route';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  ...jest.requireActual<typeof SessionModule>('@/lib/app-shell/session'),
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@/lib/integrations/github/install-start', () => ({
  beginGitHubAppInstall: jest.fn(),
  buildGitHubAppInstallUrl: jest.fn(),
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked modules and the module under test are required here, after the
// mocks are registered.
const { bindAppShellSession, readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { APP_SHELL_FLOW_COOKIE, verifyAppShellFlowToken } = jest.requireActual<
  typeof AppShellFlowModule
>('@/lib/integrations/oauth/app-shell-flow');
const { beginGitHubAppInstall, buildGitHubAppInstallUrl } = jest.requireMock<
  typeof InstallStartModule
>('@/lib/integrations/github/install-start');
const { GET } = jest.requireActual<typeof StartRouteModule>('./route');

const mockReadShell = jest.mocked(readActiveAppShellSession);
const mockBeginInstall = jest.mocked(beginGitHubAppInstall);
const mockBuildInstallUrl = jest.mocked(buildGitHubAppInstallUrl);

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

function startRequest(query = ''): NextRequest {
  return new NextRequest(`http://localhost:3000/app-shell/github-app/start${query}`);
}

beforeEach(() => {
  jest.resetAllMocks();
  mockReadShell.mockResolvedValue({
    user: shellUser('user-1'),
    session: bindAppShellSession('user-1', null),
  });
  mockBeginInstall.mockResolvedValue({ token: 'install-state', appType: 'standard' });
  mockBuildInstallUrl.mockReturnValue(
    'https://github.com/apps/kilo/installations/new?state=install-state'
  );
});

describe('GET /app-shell/github-app/start', () => {
  test('refuses an organization id the page could not resolve', async () => {
    const response = await GET(startRequest('?organizationId=not-a-uuid'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      '/app-shell/github-app?error=installation_start_refused'
    );
    expect(mockBeginInstall).not.toHaveBeenCalled();
  });

  test('starts an organization install for a well-formed id and forwards browserSso fail-closed', async () => {
    const response = await GET(startRequest(`?organizationId=${ORGANIZATION_ID}`));

    expect(mockBeginInstall).toHaveBeenCalledWith(
      { user: expect.objectContaining({ id: 'user-1' }), browserSso: {} },
      {
        organizationId: ORGANIZATION_ID,
        returnTo: `/app-shell/github-app?organizationId=${ORGANIZATION_ID}`,
        flow: 'shell',
      }
    );
    expect(response.headers.get('location')).toContain('github.com/apps');
  });

  test('forwards verified UTS browser SSO provenance to beginGitHubAppInstall', async () => {
    mockReadShell.mockResolvedValue({
      user: shellUser('user-1'),
      session: bindAppShellSession('user-1', null, 'uts-session-1'),
      browserSso: { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' },
    });

    const response = await GET(startRequest(`?organizationId=${ORGANIZATION_ID}`));

    expect(mockBeginInstall).toHaveBeenCalledWith(
      {
        user: expect.objectContaining({ id: 'user-1' }),
        browserSso: { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' },
      },
      {
        organizationId: ORGANIZATION_ID,
        returnTo: `/app-shell/github-app?organizationId=${ORGANIZATION_ID}`,
        flow: 'shell',
      }
    );
    expect(response.headers.get('location')).toContain('github.com/apps');
  });

  test("carries the shell session's original UTS and pepper binding into the flow cookie", async () => {
    const session = bindAppShellSession('user-1', 'pepper-1', 'uts-session-1');
    mockReadShell.mockResolvedValue({
      user: { ...shellUser('user-1'), web_session_pepper: 'pepper-1' },
      session,
    });

    const response = await GET(startRequest());

    const flowCookie = response.cookies.get(APP_SHELL_FLOW_COOKIE)?.value;
    expect(flowCookie).toEqual(expect.any(String));
    const callback = new NextRequest('http://localhost:3000/api/integrations/github/callback', {
      headers: { cookie: `${APP_SHELL_FLOW_COOKIE}=${flowCookie}` },
    });
    expect(await verifyAppShellFlowToken(callback, 'install-state')).toEqual(session);
  });

  test('keeps the organization context when the caller may not start the install', async () => {
    mockBeginInstall.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization role required' })
    );

    const response = await GET(startRequest(`?organizationId=${ORGANIZATION_ID}`));

    expect(response.headers.get('location')).toBe(
      `/app-shell/github-app?error=installation_start_refused&organizationId=${ORGANIZATION_ID}`
    );
  });
});
