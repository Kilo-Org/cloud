import { NextResponse } from 'next/server';
import type { FactoryApiAdmission } from './api-access';

const mockGetUserFromAuth = jest.fn();
const mockFactoryEnabled = jest.fn();
const mockGetFactoryAccess = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockGetUserFromAuth,
}));
jest.mock('./runtime', () => ({
  factoryEnabled: mockFactoryEnabled,
  getFactoryAccess: mockGetFactoryAccess,
}));

const ownerId = 'oauth/factory-owner';
const contentUrl = 'https://app.kilo.ai/api/factory/content/3fc551e5-4674-4258-abc8-3a21a75807ef';

function personalAuth(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: ownerId, is_admin: true },
    credential: 'human_bearer',
    deviceSessionId: 'device-1',
    authFailedResponse: null,
    ...overrides,
  };
}

async function admit(request: Request) {
  const { admitFactoryApiRequest } = await import('./api-access');
  return admitFactoryApiRequest(request);
}

async function expectPrivateEmpty(admission: FactoryApiAdmission, status: number) {
  expect(admission.allowed).toBe(false);
  if (admission.allowed) throw new Error('Expected a Factory API refusal');
  expect(admission.response.status).toBe(status);
  expect([...admission.response.headers.entries()]).toEqual([
    ['cache-control', 'private, no-store'],
  ]);
  expect(await admission.response.text()).toBe('');
}

describe('Factory personal API admission', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockFactoryEnabled.mockReturnValue(true);
    mockGetUserFromAuth.mockResolvedValue(personalAuth());
    mockGetFactoryAccess.mockResolvedValue('allowed');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns 404 before authentication or storage when Factory is disabled', async () => {
    mockFactoryEnabled.mockReturnValue(false);
    const admission = await admit(
      new Request(contentUrl, { headers: { cookie: 'session=secret' } })
    );
    await expectPrivateEmpty(admission, 404);
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockGetFactoryAccess).not.toHaveBeenCalled();
  });

  it.each([401, 403, 503])(
    'keeps the auth refusal status %i and retry metadata under private no-store',
    async status => {
      const authResponse = NextResponse.json(
        { error: 'Auth refusal' },
        { status, headers: status === 503 ? { 'Retry-After': '7' } : {} }
      );
      mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: authResponse });

      const admission = await admit(new Request(contentUrl, { method: 'GET' }));

      expect(admission.allowed).toBe(false);
      if (admission.allowed) throw new Error('Expected a Factory API refusal');
      expect(admission.response).toBe(authResponse);
      expect(admission.response.headers.get('cache-control')).toBe('private, no-store');
      expect(admission.response.headers.get('retry-after')).toBe(status === 503 ? '7' : null);
      expect(await admission.response.json()).toEqual({ error: 'Auth refusal' });
      expect(mockGetFactoryAccess).not.toHaveBeenCalled();
    }
  );

  it.each(['session', 'uts_session', 'human_bearer'])(
    'admits personal %s credentials and passes the real request to shared auth',
    async credential => {
      mockGetUserFromAuth.mockResolvedValue(
        personalAuth({ credential, deviceSessionId: 'device-1' })
      );
      const request = new Request(contentUrl, {
        method: 'GET',
        headers: { authorization: 'Bearer personal-token', cookie: 'session=abc' },
      });

      await expect(admit(request)).resolves.toEqual({
        allowed: true,
        ownerId,
        credential: credential === 'human_bearer' ? 'bearer' : 'browser',
      });

      expect(mockGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        requestHeaders: request.headers,
        requestPathname: '/api/factory/content/3fc551e5-4674-4258-abc8-3a21a75807ef',
        requestMethod: 'GET',
      });
      expect(mockGetFactoryAccess).toHaveBeenCalledWith(ownerId);
    }
  );

  it('admits standard browser sessions without a device session identifier', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      personalAuth({ credential: 'session', deviceSessionId: undefined })
    );

    await expect(admit(new Request(contentUrl))).resolves.toEqual({
      allowed: true,
      ownerId,
      credential: 'browser',
    });
    expect(mockGetFactoryAccess).toHaveBeenCalledWith(ownerId);
  });

  it('admits normal UTS browser sessions that carry the cookie generation binding', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      personalAuth({
        credential: 'uts_session',
        scopedUtsBrowserSession: true,
        deviceSessionId: undefined,
      })
    );

    await expect(admit(new Request(contentUrl))).resolves.toEqual({
      allowed: true,
      ownerId,
      credential: 'browser',
    });
    expect(mockGetFactoryAccess).toHaveBeenCalledWith(ownerId);
  });

  it('rejects unmarked legacy bearer tokens such as organization KiloClaw workload keys', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      personalAuth({ credential: 'human_bearer', deviceSessionId: undefined })
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expectPrivateEmpty(
      await admit(new Request(contentUrl, { headers: { authorization: 'Bearer unmarked-key' } })),
      404
    );
    expect(mockGetFactoryAccess).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('derives the owner only from authentication and ignores query or header identity', async () => {
    const request = new Request(`${contentUrl}?ownerId=oauth%2Fother&userId=oauth%2Fother`, {
      headers: { 'x-owner-id': 'oauth/other', 'x-user-id': 'oauth/other' },
    });

    await expect(admit(request)).resolves.toEqual({
      allowed: true,
      ownerId,
      credential: 'bearer',
    });
    expect(mockGetFactoryAccess).toHaveBeenCalledWith(ownerId);
  });

  it.each([
    ['delegated_workload', {}],
    ['service_assertion', {}],
    [undefined, {}],
    ['human_bearer', { cloudAgentAuthority: { ownerId } }],
    ['human_bearer', { cloudAgentRuntimeProxied: true }],
    ['human_bearer', { internalApiUse: true }],
    ['human_bearer', { botId: 'bot-1' }],
    ['human_bearer', { organizationId: 'org-1' }],
    ['human_bearer', { signedOrganizationId: 'org-1' }],
    ['human_bearer', { tokenSource: 'cloud-agent' }],
  ])(
    'rejects non-personal %s credentials (%j) without storage access',
    async (credential, extra) => {
      mockGetUserFromAuth.mockResolvedValue(personalAuth({ credential, ...extra }));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      await expectPrivateEmpty(
        await admit(new Request(contentUrl, { headers: { authorization: 'Bearer secret-token' } })),
        404
      );
      expect(mockGetFactoryAccess).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    }
  );

  it.each(['session', 'uts_session'])(
    'rejects %s browser sessions carrying a non-personal marker without storage access',
    async credential => {
      const markers = [
        { cloudAgentAuthority: { ownerId } },
        { cloudAgentRuntimeProxied: true },
        { internalApiUse: true },
        { botId: 'bot-1' },
        { organizationId: 'org-1' },
        { signedOrganizationId: 'org-1' },
        { tokenSource: 'cloud-agent' },
      ];

      for (const marker of markers) {
        jest.clearAllMocks();
        mockFactoryEnabled.mockReturnValue(true);
        mockGetFactoryAccess.mockResolvedValue('allowed');
        mockGetUserFromAuth.mockResolvedValue(
          personalAuth({ credential, deviceSessionId: undefined, ...marker })
        );

        await expectPrivateEmpty(await admit(new Request(contentUrl)), 404);
        expect(mockGetFactoryAccess).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['denied', 404],
    ['unavailable', 503],
  ])('maps %s Factory access without leaking details', async (access, status) => {
    mockGetFactoryAccess.mockResolvedValue(access);

    await expectPrivateEmpty(await admit(new Request(contentUrl)), status);
  });

  it('does not log credentials, URLs, keys or payloads', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = new Request(contentUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token' },
      body: JSON.stringify({ ownerId: 'other', payload: 'private text' }),
    });

    await expect(admit(request)).resolves.toEqual({
      allowed: true,
      ownerId,
      credential: 'bearer',
    });
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
