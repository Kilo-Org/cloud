import { NextResponse } from 'next/server';
import type { KFactoryApiAdmission } from './api-access';

const mockGetUserFromAuth = jest.fn();
const mockKFactoryEnabled = jest.fn();
const mockGetKFactoryStorageStatus = jest.fn();
const mockGetCurrentKFactoryAccessState = jest.fn();
const mockLimit = jest.fn();
const mockMembershipChain: Record<string, jest.Mock> = {
  from: jest.fn(() => mockMembershipChain),
  innerJoin: jest.fn(() => mockMembershipChain),
  where: jest.fn(() => mockMembershipChain),
  limit: mockLimit,
};
const mockSelect = jest.fn(() => mockMembershipChain);
const mockDb = { select: mockSelect };

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockGetUserFromAuth,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return mockDb;
  },
}));
jest.mock('@/lib/admin/admin-permissions', () => ({
  getCurrentKFactoryAccessState: mockGetCurrentKFactoryAccessState,
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('./runtime', () => ({
  kfactoryEnabled: mockKFactoryEnabled,
  getKFactoryStorageStatus: mockGetKFactoryStorageStatus,
}));

const ownerId = 'oauth/kfactory-owner';
const organizationId = '11111111-1111-4111-8111-111111111111';
const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
const contentUrl = 'https://app.kilo.ai/api/kfactory/content/3fc551e5-4674-4258-abc8-3a21a75807ef';

function authWith(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: ownerId, is_admin: true, is_bot: false },
    credential: 'human_bearer',
    deviceSessionId: 'device-1',
    authFailedResponse: null,
    ...overrides,
  };
}

function personalAdmissionExpected(credential: 'browser' | 'bearer') {
  return {
    allowed: true,
    actorUserId: ownerId,
    ownerId: `user:${ownerId}`,
    workspace: { kind: 'personal', ownerId: `user:${ownerId}`, organizationId: null },
    credential,
  };
}

function organizationAdmissionExpected(credential: 'browser' | 'bearer') {
  return {
    allowed: true,
    actorUserId: ownerId,
    ownerId: `org:${organizationId}`,
    workspace: {
      kind: 'organization',
      ownerId: `org:${organizationId}`,
      organizationId,
    },
    credential,
  };
}

async function admit(request: Request, options?: { browserOnly?: boolean }) {
  const { admitKFactoryApiRequest } = await import('./api-access');
  return admitKFactoryApiRequest(request, options);
}

async function expectPrivateEmpty(admission: KFactoryApiAdmission, status: number) {
  expect(admission.allowed).toBe(false);
  if (admission.allowed) throw new Error('Expected a KFactory API refusal');
  expect(admission.response.status).toBe(status);
  expect([...admission.response.headers.entries()]).toEqual([
    ['cache-control', 'private, no-store'],
  ]);
  expect(await admission.response.text()).toBe('');
}

function withOrganizationHeader(request?: Request) {
  return new Request(contentUrl, {
    method: 'GET',
    headers: {
      ...(request ? Object.fromEntries(request.headers.entries()) : {}),
      'X-KiloCode-OrganizationId': organizationId,
    },
  });
}

describe('KFactory workspace API admission', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSelect.mockImplementation(() => mockMembershipChain);
    for (const method of ['from', 'innerJoin', 'where'] as const) {
      mockMembershipChain[method]!.mockImplementation(() => mockMembershipChain);
    }
    mockLimit.mockResolvedValue([{ id: 'membership-1' }]);
    mockKFactoryEnabled.mockReturnValue(true);
    mockGetUserFromAuth.mockResolvedValue(authWith());
    mockGetKFactoryStorageStatus.mockResolvedValue('available');
    mockGetCurrentKFactoryAccessState.mockResolvedValue({
      status: 'allowed',
      personalAccountDisabled: false,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns 404 before authentication or storage when KFactory is unavailable in this deployment', async () => {
    mockKFactoryEnabled.mockReturnValue(false);
    const admission = await admit(
      new Request(contentUrl, { headers: { cookie: 'session=secret' } })
    );
    await expectPrivateEmpty(admission, 404);
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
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
      if (admission.allowed) throw new Error('Expected a KFactory API refusal');
      expect(admission.response).toBe(authResponse);
      expect(admission.response.headers.get('cache-control')).toBe('private, no-store');
      expect(admission.response.headers.get('retry-after')).toBe(status === 503 ? '7' : null);
      expect(await admission.response.json()).toEqual({ error: 'Auth refusal' });
      expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
    }
  );

  it.each(['session', 'uts_session', 'human_bearer'])(
    'admits personal %s credentials and removes the scope header from shared auth',
    async credential => {
      mockGetUserFromAuth.mockResolvedValue(authWith({ credential, deviceSessionId: 'device-1' }));
      const request = new Request(contentUrl, {
        method: 'GET',
        headers: {
          authorization: 'Bearer personal-token',
          cookie: 'session=abc',
        },
      });

      await expect(admit(request)).resolves.toEqual(
        personalAdmissionExpected(credential === 'human_bearer' ? 'bearer' : 'browser')
      );

      const authOptions = mockGetUserFromAuth.mock.calls[0]?.[0];
      expect(authOptions).toMatchObject({
        adminOnly: false,
        requestPathname: '/api/kfactory/content/3fc551e5-4674-4258-abc8-3a21a75807ef',
        requestMethod: 'GET',
        organizationMembership: 'route',
      });
      expect(authOptions.requestHeaders.get('authorization')).toBe('Bearer personal-token');
      expect(authOptions.requestHeaders.get('cookie')).toBe('session=abc');
      expect(authOptions.requestHeaders.get('X-KiloCode-OrganizationId')).toBeNull();
      expect(mockGetCurrentKFactoryAccessState).toHaveBeenCalledWith(ownerId);
      expect(mockGetKFactoryStorageStatus).toHaveBeenCalled();
    }
  );

  it('admits standard browser sessions without a device session identifier', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      authWith({ credential: 'session', deviceSessionId: undefined })
    );

    await expect(admit(new Request(contentUrl))).resolves.toEqual(
      personalAdmissionExpected('browser')
    );
  });

  it('admits normal UTS browser sessions that carry the cookie generation binding', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      authWith({
        credential: 'uts_session',
        scopedUtsBrowserSession: true,
        deviceSessionId: undefined,
      })
    );

    await expect(admit(new Request(contentUrl))).resolves.toEqual(
      personalAdmissionExpected('browser')
    );
  });

  it('admits organization scope for an active member with the explicit canonical header', async () => {
    const request = withOrganizationHeader(
      new Request(contentUrl, { headers: { authorization: 'Bearer personal-token' } })
    );

    await expect(admit(request)).resolves.toEqual(organizationAdmissionExpected('bearer'));
    const authOptions = mockGetUserFromAuth.mock.calls[0]?.[0];
    expect(authOptions.requestHeaders.get('X-KiloCode-OrganizationId')).toBeNull();
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockLimit).toHaveBeenCalledWith(1);
    expect(mockGetKFactoryStorageStatus).toHaveBeenCalled();
  });

  it('admits organization scope for a signed organization binding that matches the explicit header', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      authWith({ signedOrganizationId: organizationId, organizationId })
    );

    await expect(admit(withOrganizationHeader())).resolves.toEqual(
      organizationAdmissionExpected('bearer')
    );
  });

  it('allows organization scope for a Personal-disabled account while denying Personal', async () => {
    mockGetCurrentKFactoryAccessState.mockResolvedValue({
      status: 'allowed',
      personalAccountDisabled: true,
    });

    await expectPrivateEmpty(await admit(new Request(contentUrl)), 404);
    await expect(admit(withOrganizationHeader())).resolves.toEqual(
      organizationAdmissionExpected('bearer')
    );
  });

  it('rejects missing, mismatched or foreign organization scope and never falls back to Personal', async () => {
    mockGetUserFromAuth.mockResolvedValue(authWith({ signedOrganizationId: organizationId }));
    await expectPrivateEmpty(await admit(new Request(contentUrl)), 404);
    expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();

    await expectPrivateEmpty(
      await admit(
        new Request(contentUrl, {
          headers: { 'X-KiloCode-OrganizationId': otherOrganizationId },
        })
      ),
      404
    );
    expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();

    mockGetUserFromAuth.mockResolvedValue(authWith());
    mockLimit.mockResolvedValue([]);
    await expectPrivateEmpty(await admit(withOrganizationHeader()), 404);
    expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed', 'not-a-uuid'],
    ['empty', ''],
    ['uppercase non-canonical', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'],
    ['with internal whitespace', `${organizationId.slice(0, 8)} ${organizationId.slice(8)}`],
    ['duplicated', `${organizationId},${organizationId}`],
    ['with a second organization', `${organizationId},${otherOrganizationId}`],
  ])('rejects a %s organization header with the same non-disclosing 404', async (_label, value) => {
    await expectPrivateEmpty(
      await admit(
        new Request(contentUrl, {
          headers: { 'X-KiloCode-OrganizationId': value },
        })
      ),
      404
    );
    expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
    expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
  });

  it('rejects duplicate organization header values', async () => {
    const request = new Request(contentUrl);
    request.headers.append('X-KiloCode-OrganizationId', organizationId);
    request.headers.append('X-KiloCode-OrganizationId', organizationId);

    await expectPrivateEmpty(await admit(request), 404);
  });

  it('rejects unmarked legacy bearer tokens such as organization KiloClaw workload keys', async () => {
    mockGetUserFromAuth.mockResolvedValue(
      authWith({ credential: 'human_bearer', deviceSessionId: undefined })
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expectPrivateEmpty(
      await admit(new Request(contentUrl, { headers: { authorization: 'Bearer unmarked-key' } })),
      404
    );
    expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('derives workspace and actor only from authentication and scope selection', async () => {
    const request = new Request(`${contentUrl}?ownerId=oauth%2Fother&userId=oauth%2Fother`, {
      headers: { 'x-owner-id': 'oauth/other', 'x-user-id': 'oauth/other' },
    });

    await expect(admit(request)).resolves.toEqual(personalAdmissionExpected('bearer'));
    expect(mockGetCurrentKFactoryAccessState).toHaveBeenCalledWith(ownerId);
  });

  it.each([
    ['delegated_workload', {}],
    ['service_assertion', {}],
    [undefined, {}],
    ['human_bearer', { cloudAgentAuthority: { ownerId } }],
    ['human_bearer', { cloudAgentRuntimeProxied: true }],
    ['human_bearer', { internalApiUse: true }],
    ['human_bearer', { botId: 'bot-1' }],
    ['human_bearer', { tokenSource: 'cloud-agent' }],
    ['human_bearer', { user: { id: ownerId, is_admin: false, is_bot: true } }],
  ])('rejects non-human %s credentials (%j) without storage access', async (credential, extra) => {
    mockGetUserFromAuth.mockResolvedValue(authWith({ credential, ...extra }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expectPrivateEmpty(
      await admit(new Request(contentUrl, { headers: { authorization: 'Bearer secret-token' } })),
      404
    );
    expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
    expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it.each(['session', 'uts_session'])(
    'rejects %s browser sessions carrying a non-human marker without storage access',
    async credential => {
      const markers = [
        { cloudAgentAuthority: { ownerId } },
        { cloudAgentRuntimeProxied: true },
        { internalApiUse: true },
        { botId: 'bot-1' },
        { tokenSource: 'cloud-agent' },
        { user: { id: ownerId, is_admin: false, is_bot: true } },
      ];

      for (const marker of markers) {
        jest.clearAllMocks();
        mockKFactoryEnabled.mockReturnValue(true);
        mockGetKFactoryStorageStatus.mockResolvedValue('available');
        mockGetCurrentKFactoryAccessState.mockResolvedValue({
          status: 'allowed',
          personalAccountDisabled: false,
        });
        mockGetUserFromAuth.mockResolvedValue(
          authWith({ credential, deviceSessionId: undefined, ...marker })
        );

        await expectPrivateEmpty(await admit(new Request(contentUrl)), 404);
        expect(mockGetCurrentKFactoryAccessState).not.toHaveBeenCalled();
      }
    }
  );

  it('denies blocked or ungranted accounts without probing storage', async () => {
    mockGetCurrentKFactoryAccessState.mockResolvedValue({ status: 'denied' });

    await expectPrivateEmpty(await admit(new Request(contentUrl)), 404);
    await expectPrivateEmpty(await admit(withOrganizationHeader()), 404);
    expect(mockGetKFactoryStorageStatus).not.toHaveBeenCalled();
  });

  it('maps unavailable storage only for an authorized workspace', async () => {
    mockGetKFactoryStorageStatus.mockResolvedValue('unavailable');

    await expectPrivateEmpty(await admit(new Request(contentUrl)), 503);
    await expectPrivateEmpty(await admit(withOrganizationHeader()), 503);
  });

  it('supports browser-only API admission for instruction downloads', async () => {
    mockGetUserFromAuth.mockResolvedValue(authWith());
    await expectPrivateEmpty(await admit(withOrganizationHeader(), { browserOnly: true }), 404);

    mockGetUserFromAuth.mockResolvedValue(authWith({ credential: 'session' }));
    await expect(admit(withOrganizationHeader(), { browserOnly: true })).resolves.toEqual(
      organizationAdmissionExpected('browser')
    );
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

    await expect(admit(request)).resolves.toEqual(personalAdmissionExpected('bearer'));
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
