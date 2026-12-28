import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as TrpcInitModule from '@kilocode/web-shared/lib/trpc/init';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as TrpcRouteModule from './route';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
// The shell router builds service clients at import time; this suite only needs
// a router that answers one query.
jest.mock('@/routers/app-shell-procedures-router', () => {
  const { createTRPCRouter, baseProcedure } = jest.requireActual<typeof TrpcInitModule>(
    '@kilocode/web-shared/lib/trpc/init'
  );
  return {
    appShellProceduresRouter: createTRPCRouter({
      user: createTRPCRouter({
        getMe: baseProcedure.query(({ ctx }) => ({
          id: ctx.user.id,
          browserSso: ctx.browserSso,
        })),
      }),
    }),
  };
});

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked module and the module under test are required here.
const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { GET } = jest.requireActual<typeof TrpcRouteModule>('./route');

const mockReadActiveSession = jest.mocked(readActiveAppShellSession);

function activeSession(browserSso?: {
  ssoOrganizationId?: string;
  workosOrganizationId?: string;
}): SessionModule.ActiveAppShellSession {
  return {
    user: shellUser('user-1'),
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

function queryRequest(headers: Record<string, string> = {}) {
  return new Request('https://kilo.example/app-shell/api/trpc/user.getMe?batch=1&input=%7B%7D', {
    headers,
  });
}

describe('GET /app-shell/api/trpc', () => {
  beforeEach(() => {
    mockReadActiveSession.mockClear();
  });

  test('refuses a caller with no shell session', async () => {
    mockReadActiveSession.mockResolvedValue(null);

    const response = await GET(queryRequest());

    expect(response.status).toBe(401);
  });

  test('refuses a cross-origin caller', async () => {
    mockReadActiveSession.mockResolvedValue(activeSession());

    const response = await GET(queryRequest({ origin: 'https://evil.example' }));

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).not.toBe(500);
    expect(mockReadActiveSession).not.toHaveBeenCalled();
  });

  test('answers a same-origin query with empty browserSso for legacy sessions so SSO orgs fail closed', async () => {
    mockReadActiveSession.mockResolvedValue(activeSession());

    const response = await GET(queryRequest({ origin: 'https://kilo.example' }));

    expect(response.status).toBe(200);
    expect(mockReadActiveSession).toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual([
      { result: { data: { id: 'user-1', browserSso: {} } } },
    ]);
  });

  test('propagates verified UTS browser SSO provenance into the tRPC context', async () => {
    mockReadActiveSession.mockResolvedValue(
      activeSession({ ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' })
    );

    const response = await GET(queryRequest({ origin: 'https://kilo.example' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        result: {
          data: {
            id: 'user-1',
            browserSso: { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' },
          },
        },
      },
    ]);
  });
});
