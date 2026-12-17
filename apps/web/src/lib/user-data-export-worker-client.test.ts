const LEGACY_WORKER_URL = 'http://127.0.0.1:8787';
const UTS_WORKER_URL = 'http://localhost:8818';
let mockWorkerUrl = LEGACY_WORKER_URL;
const mockBrowserSetup = jest.fn();
const mockBrowserMint = jest.fn();
const mockCurrentPepper = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get USER_DATA_EXPORT_WORKER_URL() {
    return mockWorkerUrl;
  },
  NEXTAUTH_URL: 'http://localhost:3000',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual = jest.requireActual<typeof KiloTokenSigning>('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateBoundedInternalServiceToken: jest.fn(actual.generateBoundedInternalServiceToken),
  };
});
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => {
  const actual = jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens');
  return { ...actual, stsCallerToken: jest.fn() };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  existingBrowserSessionSetup: (...args: unknown[]) => mockBrowserSetup(...args),
}));

jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  readWebSessionPepper: (...args: unknown[]) => mockCurrentPepper(...args),
}));

import { SignJWT, generateKeyPair } from 'jose';
import jwt from 'jsonwebtoken';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import {
  __test__,
  dispatchUserDataExport,
  requestUserDataExportDownload,
} from '@/lib/user-data-export-worker-client';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  EXPORT_DISPATCH_TARGET_AUDIENCE,
  EXPORT_DISPATCH_TARGET_HEADER,
} from '@kilocode/worker-utils/export-dispatch-target';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';

const mockMint = jest.mocked(stsCallerToken);
const mockAssertion = jest.mocked(generateBoundedInternalServiceToken);
const PRODUCTION_ORIGIN = 'https://user-data-export.kilosessions.ai';

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
  mockWorkerUrl = LEGACY_WORKER_URL;
  mockMint.mockReset();
  mockAssertion.mockClear();
});

describe('user data export Worker client', () => {
  it.each([
    ['http://127.0.0.1:8787', true],
    ['http://localhost:8787', true],
    ['http://[::1]:8787', true],
    [PRODUCTION_ORIGIN, true],
    ['https://example.com', false],
    ['https://user-data-export.kiloapps.io', false],
    ['http://user-data-export.kilosessions.ai', false],
    ['not a url', false],
  ])('allows only configured safe Worker origins: %s', (value, allowed) => {
    expect(__test__.exportWorkerUrl(value) !== null).toBe(allowed);
  });

  it('sends only the STS credential and the bounded assertion outside Vercel production', async () => {
    mockWorkerUrl = 'http://127.0.0.1:8787';
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
    });
    mockMint.mockResolvedValue('synthetic-service-proof');
    const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const response = await __test__.postExportWorker(
      '/internal/exports/dispatch',
      'user-id',
      { exportId: 'id' },
      fetchImpl
    );

    expect(mockMint).toHaveBeenCalledWith('development', {
      audience: 'user-data-export',
      scope: 'user-data-export:internal.dispatch',
    });
    const request = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
    const headers = new Headers(request?.headers);
    expect(headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(
      `Bearer ${'synthetic-service-proof'}`
    );
    expect(headers.get('x-internal-api-key')).toBeNull();
    const authorization = headers.get('authorization');
    expect(authorization).toMatch(/^Bearer /);
    const decoded = jwt.decode(authorization?.slice(7) ?? '') as jwt.JwtPayload;
    expect(decoded.kiloUserId).toBe('user-id');
    expect(decoded.aud).toBe('user-data-export');
    expect(decoded.exp! - decoded.iat!).toBe(300);
    expect(JSON.parse(String(request?.body))).toEqual({ exportId: 'id' });
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL('/internal/exports/dispatch', 'http://127.0.0.1:8787'),
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
      })
    );
    expect(response?.status).toBe(202);
  });

  it('sends only the STS credential in Vercel production', async () => {
    mockWorkerUrl = PRODUCTION_ORIGIN;
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    mockMint.mockResolvedValue('synthetic-service-proof');
    const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const response = await __test__.postExportWorker(
      '/internal/exports/dispatch',
      'user-id',
      { exportId: 'id' },
      fetchImpl
    );

    expect(mockMint).toHaveBeenCalled();
    const request = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
    const headers = new Headers(request?.headers);
    expect(headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toMatch(/^Bearer ./);
    expect(headers.get('x-internal-api-key')).toBeNull();
    expect(response?.status).toBe(202);
  });

  it.each([
    ['dispatch', 'development', 'http://127.0.0.1:8787'],
    ['download', 'development', 'http://127.0.0.1:8787'],
    ['dispatch', 'production', PRODUCTION_ORIGIN],
    ['download', 'production', `${PRODUCTION_ORIGIN}/`],
  ] as const)(
    'sends a separate STS proof for %s in %s',
    async (operation, environment, baseUrl) => {
      mockWorkerUrl = baseUrl;
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_ENV: environment === 'production' ? 'production' : undefined,
        VERCEL_TARGET_ENV: environment === 'production' ? 'production' : undefined,
      });
      const serviceProof = 'synthetic-service-proof';
      mockMint.mockResolvedValue(serviceProof);
      const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 202 }));
      await __test__.postExportWorker(`/internal/exports/${operation}`, 'user-id', {}, fetchImpl);

      expect(mockMint).toHaveBeenCalledWith(environment, {
        audience: 'user-data-export',
        scope: `user-data-export:internal.${operation}`,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]?.[0]).toEqual(
        new URL(`/internal/exports/${operation}`, baseUrl)
      );
      const request = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
      const headers = new Headers(request?.headers);
      expect(headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(`Bearer ${serviceProof}`);
      expect(headers.get('x-internal-api-key')).toBeNull();
      const bearer = headers.get('authorization')?.slice(7) ?? '';
      expect(jwt.decode(bearer)).toMatchObject({ aud: 'user-data-export', kiloUserId: 'user-id' });
      expect(request?.redirect).toBe('error');
    }
  );

  it.each([
    ['an unexpected host', 'https://other.example.test'],
    ['a nondefault port', `${PRODUCTION_ORIGIN}:8443`],
    ['URL userinfo', 'https://fixture@user-data-export.kilosessions.ai'],
  ])('refuses %s before either mint or fetch', async (_kind, url) => {
    mockWorkerUrl = url;
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    mockMint.mockResolvedValue('synthetic-service-proof');
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
    const input = { exportId: 'id', kiloUserId: 'user-id', generation: 1 };
    const unavailable = { kind: 'unavailable', reason: 'not_configured' };

    await expect(dispatchUserDataExport(input)).resolves.toEqual(unavailable);
    await expect(requestUserDataExportDownload(input)).resolves.toEqual(unavailable);
    expect(mockMint).not.toHaveBeenCalled();
    expect(mockAssertion).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not send a legacy credential when STS cannot mint', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
    });
    mockMint.mockRejectedValue(new Error('synthetic unavailable issuer'));
    const fetchImpl = jest.fn();
    await expect(
      __test__.postExportWorker('/internal/exports/dispatch', 'user-id', {}, fetchImpl)
    ).resolves.toBeNull();
    expect(mockMint).toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns an unavailable result when the Worker defers signing', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
    });
    mockMint.mockResolvedValue('synthetic-service-proof');
    const response = await __test__.postExportWorker(
      '/internal/exports/download',
      'user-id',
      { exportId: 'id' },
      jest.fn().mockResolvedValue(new Response(null, { status: 501 }))
    );
    expect(response?.status).toBe(501);
  });
});

describe('personal export download from a UTS browser session', () => {
  const issuer = 'http://localhost:8790';
  const userId = 'user-id';
  const sid = '1be016e1-bc7b-46a9-b54c-4ca712177c4a';
  const serviceProof = 'fixture-service-proof';
  const jti = '9a8b3f56-2268-4263-8895-2873c4c77d1e';
  const exportId = 'aee83637-9f42-48bb-9e3b-eeaa0279ef22';
  const scope = 'user-data-export:exports.download';
  const sessionDeadline = Math.floor(Date.now() / 1000) + 3600;
  const artifact = {
    downloadUrl: 'https://downloads.example.test/test-export',
    expiresAt: '2026-12-03T00:00:00Z',
  };
  const input = {
    exportId,
    kiloUserId: userId,
    browserSession: {
      scopedUtsBrowserSession: true as const,
      headersList: new Headers({ cookie: 'fixture=browser' }),
      webSessionId: sid,
      webSessionPepper: 'fixture-browser-binding',
      utsBrowserSession: {
        handle: 'fixture-browser-handle',
        expiresAt: sessionDeadline,
        generation: sid,
        reservationLive: false,
        sso: null,
      },
    },
  };
  let key: CryptoKey;

  beforeAll(async () => {
    ({ privateKey: key } = await generateKeyPair('EdDSA', { crv: 'Ed25519' }));
  });

  async function signedToken(overrides?: Record<string, unknown>) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      env: 'development',
      aud: 'user-data-export',
      sub: userId,
      client_id: 'kilo-web',
      scope,
      sid,
      iat: now,
      exp: now + 300,
      jti,
      ...overrides,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
      .sign(key);
  }

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
    });
    mockWorkerUrl = UTS_WORKER_URL;
    mockBrowserSetup.mockReset().mockReturnValue({
      issuer,
      environment: 'development',
      client: { mintAccountTokenWithDeadline: mockBrowserMint },
    });
    mockBrowserMint.mockReset();
    // The primary pepper the recheck reads, matching the cookie's binding.
    mockCurrentPepper.mockReset().mockResolvedValue(input.browserSession.webSessionPepper);
    mockMint.mockResolvedValue(serviceProof);
  });

  describe('personal immediate dispatch', () => {
    const dispatchScope = 'user-data-export:exports.dispatch';
    const dispatchInput = { ...input, generation: 7 };

    it('sends the exact generation with a scoped bearer and an independent service proof', async () => {
      const token = await signedToken({ scope: dispatchScope });
      mockBrowserMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });
      const fetchImpl = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 202 }));

      await expect(dispatchUserDataExport(dispatchInput)).resolves.toEqual({ kind: 'accepted' });
      expect(mockBrowserMint).toHaveBeenCalledWith(
        'fixture-browser-handle',
        { scope: dispatchScope },
        undefined
      );
      expect(mockMint).toHaveBeenCalledWith('development', {
        audience: 'user-data-export',
        scope: 'user-data-export:internal.dispatch',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const targetHeader = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get(
        EXPORT_DISPATCH_TARGET_HEADER
      );
      expect(jwt.decode(targetHeader ?? '')).toMatchObject({
        aud: EXPORT_DISPATCH_TARGET_AUDIENCE,
        kiloUserId: userId,
        utsJti: jti,
        exportId,
        generation: 7,
      });
      expect(fetchImpl).toHaveBeenCalledWith(
        new URL(`${UTS_WORKER_URL}/internal/exports/dispatch`),
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            [EXPORT_DISPATCH_TARGET_HEADER]: expect.any(String),
            [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${serviceProof}`,
          },
          body: JSON.stringify({ version: 1, operation: 'generate', exportId, generation: 7 }),
        })
      );
    });

    it('signs the dispatch target with the dedicated secret when one is provisioned', async () => {
      const dedicated = 'dedicated-export-dispatch-secret-fixture';
      process.env.USER_DATA_EXPORT_DISPATCH_SECRET = dedicated;
      try {
        const token = await signedToken({ scope: dispatchScope });
        mockBrowserMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });
        const fetchImpl = jest
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response(null, { status: 202 }));

        await expect(dispatchUserDataExport(dispatchInput)).resolves.toEqual({
          kind: 'accepted',
        });
        const targetHeader = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get(
          EXPORT_DISPATCH_TARGET_HEADER
        );
        expect(targetHeader).not.toBeNull();
        expect(() =>
          jwt.verify(targetHeader ?? '', dedicated, {
            algorithms: ['HS256'],
            audience: EXPORT_DISPATCH_TARGET_AUDIENCE,
          })
        ).not.toThrow();
        expect(process.env.NEXTAUTH_SECRET).toBeTruthy();
        expect(() =>
          jwt.verify(targetHeader ?? '', process.env.NEXTAUTH_SECRET ?? '', {
            algorithms: ['HS256'],
            audience: EXPORT_DISPATCH_TARGET_AUDIENCE,
          })
        ).toThrow();
      } finally {
        delete process.env.USER_DATA_EXPORT_DISPATCH_SECRET;
      }
    });

    it('mints nothing when the account pepper rotated after the request authenticated', async () => {
      mockCurrentPepper.mockResolvedValue('rotated-after-authentication');
      const fetchImpl = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 202 }));

      await expect(dispatchUserDataExport(dispatchInput)).resolves.toEqual({
        kind: 'unavailable',
        reason: 'not_configured',
      });
      expect(mockCurrentPepper).toHaveBeenCalledWith(userId);
      expect(mockBrowserMint).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('mints nothing when the primary cannot be read', async () => {
      mockCurrentPepper.mockRejectedValue(new Error('primary unavailable'));
      const fetchImpl = jest.spyOn(globalThis, 'fetch');

      await expect(dispatchUserDataExport(dispatchInput)).resolves.toMatchObject({
        kind: 'unavailable',
      });
      expect(mockBrowserMint).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each(['fixed cookie', 'no session'] as const)('sends a bounded bearer: %s', async arm => {
      const browserSession =
        arm === 'fixed cookie'
          ? { ...dispatchInput.browserSession, scopedUtsBrowserSession: undefined }
          : undefined;
      const fetchImpl = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 202 }));
      await expect(dispatchUserDataExport({ ...dispatchInput, browserSession })).resolves.toEqual({
        kind: 'accepted',
      });
      expect(mockBrowserSetup).not.toHaveBeenCalled();
      const bearer = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('authorization');
      expect(jwt.decode(bearer?.slice(7) ?? '')).toMatchObject({
        kiloUserId: userId,
        aud: 'user-data-export',
        tokenPurpose: 'internal-service',
        credentialExchange: false,
      });
    });

    it.each([
      ['origin', 0],
      ['refused mint', 0],
      ['download scope', 0],
      ['another audience', 0],
      ['another owner', 0],
      ['receiver refusal', 1],
    ] as const)('never falls back to the legacy bearer after %s', async (fault, requests) => {
      if (fault === 'origin') mockWorkerUrl = LEGACY_WORKER_URL;
      if (fault === 'refused mint') mockBrowserMint.mockResolvedValue({ kind: 'invalid_session' });
      if (fault === 'download scope')
        mockBrowserMint.mockResolvedValue({
          kind: 'ok',
          value: { token: await signedToken({ scope }), sessionDeadline },
        });
      if (fault === 'another audience')
        mockBrowserMint.mockResolvedValue({
          kind: 'ok',
          value: {
            token: await signedToken({ scope: dispatchScope, aud: 'another-service' }),
            sessionDeadline,
          },
        });
      if (fault === 'another owner')
        mockBrowserMint.mockResolvedValue({
          kind: 'ok',
          value: {
            token: await signedToken({ scope: dispatchScope, sub: 'other-user' }),
            sessionDeadline,
          },
        });
      if (fault === 'receiver refusal')
        mockBrowserMint.mockResolvedValue({
          kind: 'ok',
          value: { token: await signedToken({ scope: dispatchScope }), sessionDeadline },
        });
      const fetchImpl = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 401 }));
      await expect(dispatchUserDataExport(dispatchInput)).resolves.toMatchObject({
        kind: 'unavailable',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(requests);
      expect(mockBrowserMint).toHaveBeenCalledTimes(fault === 'origin' ? 0 : 1);
      if (requests === 1) {
        const bearer =
          new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('authorization')?.slice(7) ?? '';
        expect(jwt.decode(bearer)).toMatchObject({ scope: dispatchScope, sub: userId });
      }
    });
  });

  afterEach(() => {
    mockWorkerUrl = LEGACY_WORKER_URL;
  });

  it('sends only the scoped UTS user token and independent download service proof to the pinned route', async () => {
    const token = await signedToken();
    mockBrowserMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });
    const fetchImpl = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(artifact));

    await expect(requestUserDataExportDownload(input)).resolves.toEqual({
      kind: 'available',
      ...artifact,
    });
    expect(mockBrowserMint).toHaveBeenCalledWith('fixture-browser-handle', { scope }, undefined);
    expect(mockMint).toHaveBeenCalledWith('development', {
      audience: 'user-data-export',
      scope: 'user-data-export:internal.download',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(`${UTS_WORKER_URL}/internal/exports/download`),
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${serviceProof}`,
        },
        body: JSON.stringify({ version: 1, exportId }),
      })
    );
  });

  it('sends a bounded user assertion without a browser grant', async () => {
    const fetchImpl = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(artifact));
    await expect(requestUserDataExportDownload({ exportId, kiloUserId: userId })).resolves.toEqual({
      kind: 'available',
      ...artifact,
    });
    expect(mockBrowserSetup).not.toHaveBeenCalled();
    const bearer = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('authorization');
    expect(jwt.decode(bearer?.slice(7) ?? '')).toMatchObject({
      kiloUserId: userId,
      aud: 'user-data-export',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
    });
  });

  it.each([
    ['subject', { sub: 'different-user' }],
    ['session', { sid: jti }],
    ['operation', { scope: 'user-data-export:exports.dispatch' }],
    ['organization', { org: jti }],
    ['actor', { act: { sub: 'other-service' }, req: 'other-service' }],
  ])('refuses a UTS reply with the wrong %s and does not contact the worker', async (_, claims) => {
    mockBrowserMint.mockResolvedValue({
      kind: 'ok',
      value: { token: await signedToken(claims), sessionDeadline },
    });
    const fetchImpl = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    await expect(requestUserDataExportDownload(input)).resolves.toMatchObject({
      kind: 'unavailable',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['other destination', 'reserved browser session', 'bearer header'])(
    'refuses before minting: %s',
    async mismatch => {
      let attempted = input;
      if (mismatch === 'other destination') mockWorkerUrl = LEGACY_WORKER_URL;
      if (mismatch === 'reserved browser session') {
        attempted = {
          ...input,
          browserSession: {
            ...input.browserSession,
            utsBrowserSession: {
              ...input.browserSession.utsBrowserSession,
              reservationLive: true,
            },
          },
        };
      }
      if (mismatch === 'bearer header') {
        attempted = {
          ...input,
          browserSession: {
            ...input.browserSession,
            headersList: new Headers({ authorization: '' }),
          },
        };
      }
      const fetchImpl = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
      await expect(requestUserDataExportDownload(attempted)).resolves.toMatchObject({
        kind: 'unavailable',
      });
      expect(mockBrowserMint).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('does not try the legacy assertion after the issuer or receiver refuses', async () => {
    const fetchImpl = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 401 }));
    mockBrowserMint.mockResolvedValueOnce({ kind: 'invalid_session' });
    await expect(requestUserDataExportDownload(input)).resolves.toMatchObject({
      kind: 'unavailable',
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    mockBrowserMint.mockResolvedValueOnce({
      kind: 'ok',
      value: { token: await signedToken(), sessionDeadline },
    });
    await expect(requestUserDataExportDownload(input)).resolves.toMatchObject({
      kind: 'unavailable',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
