import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { decodeJwt } from 'jose';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createSessionSyncCaller } from '@/lib/session-sync/caller';

const mockSessionSyncWorkerUrl = { value: 'https://session-sync.example.test' };
const mockGetResourceDelegationAuthority = jest.fn<Promise<unknown>, unknown[]>();
const mockReadNextAuthSecret = jest.fn<Promise<string>, []>();

jest.mock('@/lib/web-config.server', () => ({
  get SESSION_SYNC_WORKER_URL() {
    return mockSessionSyncWorkerUrl.value;
  },
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  getResourceDelegationAuthority: (...args: unknown[]) =>
    mockGetResourceDelegationAuthority(...args),
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  readNextAuthSecret: () => mockReadNextAuthSecret(),
}));

const ORG_ID = '00000000-0000-4000-8000-000000000303';
const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000404';
let userCounter = 0;

function makeUser(id = `00000000-0000-4000-8000-${String(++userCounter).padStart(12, '0')}`): User {
  return { id, api_token_pepper: `pepper-${userCounter}` } as User;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function bearer(value: string): string {
  return ['Bearer', value].join(' ');
}

function grantResponse(
  userId: string,
  options: {
    token?: string;
    expiresInSeconds?: number;
    tenant?: { type: 'user' | 'organization'; id: string };
  } = {}
): Response {
  return Response.json({
    version: 1,
    token: options.token ?? 'sync-grant-token',
    expiresAt: new Date((nowSeconds() + (options.expiresInSeconds ?? 300)) * 1000).toISOString(),
    tenant: options.tenant ?? { type: 'user', id: userId },
    userID: userId,
  });
}

function context(
  user: User,
  overrides: Partial<TRPCContext> = {}
): Pick<TRPCContext, 'user' | 'headersList' | 'userBearerFamily' | 'utsGrant' | 'deviceSessionId'> {
  return {
    user,
    headersList: new Headers(),
    ...overrides,
  };
}

function exchangeAuthorization(fetchSpy: jest.SpiedFunction<typeof fetch>, call = 0): string {
  const init = fetchSpy.mock.calls[call]?.[1];
  const header = new Headers(init?.headers).get('authorization') ?? '';
  const [scheme, token = ''] = header.split(' ');
  expect(scheme).toBe('Bearer');
  expect(token).not.toBe('');
  return token;
}

describe('createSessionSyncCaller', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    mockGetResourceDelegationAuthority.mockReset();
    mockReadNextAuthSecret.mockReset();
    mockReadNextAuthSecret.mockResolvedValue('synthetic-nextauth-secret');
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('mints a short-lived server credential and exchanges it for a grant for browser sessions', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy.mockResolvedValue(grantResponse(user.id, { token: 'browser-grant' }));

    await expect(createSessionSyncCaller(context(user), undefined)).resolves.toEqual({
      authorization: bearer('browser-grant'),
    });

    expect(mockGetResourceDelegationAuthority).toHaveBeenCalledWith(user, {
      headers: expect.any(Headers),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${mockSessionSyncWorkerUrl.value}/v1/auth/exchange`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{"version":1}');

    const claims = decodeJwt(exchangeAuthorization(fetchSpy));
    expect(claims).toMatchObject({
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      env: process.env.NODE_ENV,
      aud: KILO_API_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: true,
    });
    expect(claims.exp).toBeGreaterThan(claims.iat as number);
    expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(300);
    expect(claims).not.toHaveProperty('organizationId');
  });

  it('propagates the validated organization in the exchange body and never forwards the caller bearer', async () => {
    const user = makeUser();
    const callerToken = 'raw-caller-token';
    const headers = new Headers({ authorization: bearer(callerToken) });
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy.mockResolvedValue(
      grantResponse(user.id, {
        token: 'org-grant',
        tenant: { type: 'organization', id: ORG_ID },
      })
    );

    await expect(
      createSessionSyncCaller(context(user, { headersList: headers }), ORG_ID)
    ).resolves.toEqual({ authorization: bearer('org-grant') });

    expect(mockGetResourceDelegationAuthority).toHaveBeenCalledWith(user, {
      headers,
      organizationId: ORG_ID,
    });
    const init = fetchSpy.mock.calls[0]?.[1];
    expect(init?.body).toBe(JSON.stringify({ version: 1, organizationID: ORG_ID }));
    const exchanged = exchangeAuthorization(fetchSpy);
    expect(exchanged).not.toBe(callerToken);
    expect(decodeJwt(exchanged)).not.toHaveProperty('organizationId');
  });

  it('reuses a valid cached grant for the same user and organization', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy.mockResolvedValue(grantResponse(user.id, { token: 'cached-grant' }));

    const ctx = context(user);
    const first = await createSessionSyncCaller(ctx, ORG_ID);
    const second = await createSessionSyncCaller(ctx, ORG_ID);

    expect(first).toEqual({ authorization: bearer('cached-grant') });
    expect(second).toEqual(first);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockGetResourceDelegationAuthority).toHaveBeenCalledTimes(1);
  });

  it('reuses a valid cached grant across requests while re-checking authority each time', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy.mockResolvedValue(grantResponse(user.id, { token: 'cross-request-grant' }));

    const first = await createSessionSyncCaller(
      context(user, { headersList: new Headers() }),
      ORG_ID
    );
    const second = await createSessionSyncCaller(
      context(user, { headersList: new Headers() }),
      ORG_ID
    );

    expect(first).toEqual({ authorization: bearer('cross-request-grant') });
    expect(second).toEqual(first);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockGetResourceDelegationAuthority).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a grant that is about to expire', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy
      .mockResolvedValueOnce(
        grantResponse(user.id, { token: 'expiring-grant', expiresInSeconds: 10 })
      )
      .mockResolvedValueOnce(grantResponse(user.id, { token: 'fresh-grant' }));

    await expect(
      createSessionSyncCaller(context(user, { headersList: new Headers() }), undefined)
    ).resolves.toEqual({ authorization: bearer('expiring-grant') });
    await expect(
      createSessionSyncCaller(context(user, { headersList: new Headers() }), undefined)
    ).resolves.toEqual({ authorization: bearer('fresh-grant') });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('does not share cached grants across device sessions', async () => {
    const user = makeUser();
    const firstSession = '00000000-0000-4000-8000-000000000801';
    const secondSession = '00000000-0000-4000-8000-000000000802';
    mockGetResourceDelegationAuthority
      .mockResolvedValueOnce({
        user,
        credentialKind: 'device-access',
        expiresAt: nowSeconds() + 300,
        deviceSessionId: firstSession,
      })
      .mockResolvedValueOnce({
        user,
        credentialKind: 'device-access',
        expiresAt: nowSeconds() + 300,
        deviceSessionId: secondSession,
      });
    fetchSpy
      .mockResolvedValueOnce(grantResponse(user.id, { token: 'first-device-grant' }))
      .mockResolvedValueOnce(grantResponse(user.id, { token: 'second-device-grant' }));

    await expect(
      createSessionSyncCaller(context(user, { headersList: new Headers() }), undefined)
    ).resolves.toEqual({ authorization: bearer('first-device-grant') });
    await expect(
      createSessionSyncCaller(context(user, { headersList: new Headers() }), undefined)
    ).resolves.toEqual({ authorization: bearer('second-device-grant') });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('caches grants per organization', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy
      .mockResolvedValueOnce(grantResponse(user.id, { token: 'first-org-grant' }))
      .mockResolvedValueOnce(grantResponse(user.id, { token: 'second-org-grant' }));

    await createSessionSyncCaller(context(user), ORG_ID);
    await createSessionSyncCaller(context(user), OTHER_ORG_ID);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
      version: 1,
      organizationID: OTHER_ORG_ID,
    });
  });

  it('caps the credential lifetime and carries the source device session for delegated authority checks', async () => {
    const user = makeUser();
    const expiresAt = nowSeconds() + 45;
    const deviceSessionId = '00000000-0000-4000-8000-000000000606';
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'device-access',
      expiresAt,
      deviceSessionId,
    });
    fetchSpy.mockResolvedValue(grantResponse(user.id));

    await createSessionSyncCaller(context(user), undefined);

    const claims = decodeJwt(exchangeAuthorization(fetchSpy));
    expect(claims.exp).toBeLessThanOrEqual(expiresAt);
    expect(claims.deviceSessionId).toBe(deviceSessionId);
    expect(claims.tokenPurpose).toBe('device-access');
    expect(claims.credentialExchange).toBe(false);
  });

  it('uses the verified UTS context directly and caps the credential at its grant expiry', async () => {
    const user = makeUser();
    const grantExpiresAt = nowSeconds() + 120;
    fetchSpy.mockResolvedValue(
      grantResponse(user.id, { token: 'uts-grant', expiresInSeconds: 120 })
    );

    await expect(
      createSessionSyncCaller(
        context(user, {
          userBearerFamily: 'uts',
          utsGrant: {
            sid: '00000000-0000-4000-8000-000000000707',
            issuedAt: nowSeconds(),
            expiresAt: grantExpiresAt,
          },
        }),
        undefined
      )
    ).resolves.toEqual({ authorization: bearer('uts-grant') });

    expect(mockGetResourceDelegationAuthority).not.toHaveBeenCalled();
    const claims = decodeJwt(exchangeAuthorization(fetchSpy));
    expect(claims.exp).toBeLessThanOrEqual(grantExpiresAt);
    expect(claims.tokenPurpose).toBe('human-api');
  });

  it('propagates resource-delegation refusals before exchanging', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Delegated credentials cannot mint' })
    );

    await expect(createSessionSyncCaller(context(user), undefined)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not cache a failed exchange', async () => {
    const user = makeUser();
    mockGetResourceDelegationAuthority.mockResolvedValue({
      user,
      credentialKind: 'human-api',
    });
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'invalid_grant', message: 'expired' } }), {
          status: 401,
        })
      )
      .mockResolvedValueOnce(grantResponse(user.id, { token: 'recovered-grant' }));

    const ctx = context(user);
    await expect(createSessionSyncCaller(ctx, undefined)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(createSessionSyncCaller(ctx, undefined)).resolves.toEqual({
      authorization: bearer('recovered-grant'),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
