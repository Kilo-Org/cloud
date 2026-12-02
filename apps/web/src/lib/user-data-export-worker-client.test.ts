jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  USER_DATA_EXPORT_WORKER_URL: 'http://127.0.0.1:8787',
  isBoundedInternalServiceTokenIssuanceEnabled: () => false,
}));

jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual = jest.requireActual<typeof KiloTokenSigning>('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateBoundedInternalServiceToken: jest.fn(actual.generateBoundedInternalServiceToken),
  };
});
jest.mock('@kilocode/web-shared/lib/service-sender-sts', () => ({
  serviceSenderToken: jest.fn(),
}));

import jwt from 'jsonwebtoken';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import {
  __test__,
  dispatchUserDataExport,
  requestUserDataExportDownload,
} from '@/lib/user-data-export-worker-client';
import { serviceSenderToken } from '@kilocode/web-shared/lib/service-sender-sts';
import type * as WebConfig from '@kilocode/web-shared/lib/config.server';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';

const mockMint = jest.mocked(serviceSenderToken);
const mockAssertion = jest.mocked(generateBoundedInternalServiceToken);
const mockConfig = jest.requireMock<typeof WebConfig>('@kilocode/web-shared/lib/config.server');
const PRODUCTION_ORIGIN = 'https://user-data-export.kilosessions.ai';

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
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

  it.each(['http://127.0.0.1:8787', `${PRODUCTION_ORIGIN}:8443`])(
    'keeps the legacy secret and the bounded assertion at %s',
    async baseUrl => {
      jest.replaceProperty(mockConfig, 'USER_DATA_EXPORT_WORKER_URL', baseUrl);
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        USER_DATA_EXPORT_SENDER_AUTH: 'legacy',
      });
      const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 202 }));
      const response = await __test__.postExportWorker(
        '/internal/exports/dispatch',
        'user-id',
        { exportId: 'id' },
        fetchImpl
      );

      const request = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
      const authorization = new Headers(request?.headers).get('authorization');
      expect(authorization).toMatch(/^Bearer /);
      const decoded = jwt.decode(authorization?.slice(7) ?? '') as jwt.JwtPayload;
      expect(decoded.kiloUserId).toBe('user-id');
      expect(decoded.aud).toBe('user-data-export');
      expect(decoded.exp! - decoded.iat!).toBe(300);
      expect(JSON.parse(String(request?.body))).toEqual({ exportId: 'id' });
      expect(fetchImpl).toHaveBeenCalledWith(
        new URL('/internal/exports/dispatch', baseUrl),
        expect.objectContaining({
          redirect: 'error',
          headers: expect.objectContaining({
            authorization: expect.stringMatching(/^Bearer /),
            'x-internal-api-key': 'test-secret',
          }),
          signal: expect.any(AbortSignal),
        })
      );
      expect(response?.status).toBe(202);
      expect(mockMint).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['dispatch', 'development', 'http://127.0.0.1:8787'],
    ['download', 'development', 'http://127.0.0.1:8787'],
    ['dispatch', 'production', PRODUCTION_ORIGIN],
    ['download', 'production', `${PRODUCTION_ORIGIN}/`],
  ] as const)(
    'sends a separate STS proof for %s in %s',
    async (operation, environment, baseUrl) => {
      jest.replaceProperty(mockConfig, 'USER_DATA_EXPORT_WORKER_URL', baseUrl);
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_ENV: environment === 'production' ? 'production' : undefined,
        VERCEL_TARGET_ENV: environment === 'production' ? 'production' : undefined,
        USER_DATA_EXPORT_SENDER_AUTH: 'sts',
      });
      const serviceProof = 'synthetic-service-proof';
      mockMint.mockResolvedValue({ kind: 'token', token: serviceProof });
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
    jest.replaceProperty(mockConfig, 'USER_DATA_EXPORT_WORKER_URL', url);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      USER_DATA_EXPORT_SENDER_AUTH: 'sts',
    });
    mockMint.mockResolvedValue({ kind: 'token', token: 'synthetic-service-proof' });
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
      USER_DATA_EXPORT_SENDER_AUTH: 'sts',
    });
    mockMint.mockResolvedValue({
      kind: 'failed',
      failure: { errorName: 'synthetic unavailable issuer' },
    });
    const fetchImpl = jest.fn();
    await expect(
      __test__.postExportWorker('/internal/exports/dispatch', 'user-id', {}, fetchImpl)
    ).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns an unavailable result when the Worker defers signing', async () => {
    const response = await __test__.postExportWorker(
      '/internal/exports/download',
      'user-id',
      { exportId: 'id' },
      jest.fn().mockResolvedValue(new Response(null, { status: 501 }))
    );
    expect(response?.status).toBe(501);
  });
});
