jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  USER_DATA_EXPORT_WORKER_URL: 'http://127.0.0.1:8787',
  isBoundedInternalServiceTokenIssuanceEnabled: () => false,
}));

jest.mock('@kilocode/web-shared/lib/service-sender-sts', () => ({
  serviceSenderToken: jest.fn(),
}));

import jwt from 'jsonwebtoken';
import { __test__ } from '@/lib/user-data-export-worker-client';
import { serviceSenderToken } from '@kilocode/web-shared/lib/service-sender-sts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';

const mockMint = jest.mocked(serviceSenderToken);

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
  mockMint.mockReset();
});

describe('user data export Worker client', () => {
  it.each([
    ['http://127.0.0.1:8787', true],
    ['http://localhost:8787', true],
    ['http://[::1]:8787', true],
    ['https://user-data-export.kilosessions.ai', true],
    ['https://example.com', false],
    ['https://user-data-export.kiloapps.io', false],
    ['http://user-data-export.kilosessions.ai', false],
    ['not a url', false],
  ])('allows only configured safe Worker origins: %s', (value, allowed) => {
    expect(__test__.exportWorkerUrl(value) !== null).toBe(allowed);
  });

  it('uses the internal API secret plus a five-minute audience-bound user assertion', async () => {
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
      new URL('http://127.0.0.1:8787/internal/exports/dispatch'),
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
  });

  it.each(['dispatch', 'download'] as const)(
    'sends a separate STS proof for %s',
    async operation => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_ENV: undefined,
        VERCEL_TARGET_ENV: undefined,
        USER_DATA_EXPORT_SENDER_AUTH: 'sts',
      });
      const serviceProof = 'synthetic-service-proof';
      mockMint.mockResolvedValue({ kind: 'token', token: serviceProof });
      const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 202 }));
      await __test__.postExportWorker(`/internal/exports/${operation}`, 'user-id', {}, fetchImpl);

      expect(mockMint).toHaveBeenCalledWith('development', {
        audience: 'user-data-export',
        scope: `user-data-export:internal.${operation}`,
      });
      const request = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
      const headers = new Headers(request?.headers);
      expect(headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(`Bearer ${serviceProof}`);
      expect(headers.get('x-internal-api-key')).toBeNull();
      const bearer = headers.get('authorization')?.slice(7) ?? '';
      expect(jwt.decode(bearer)).toMatchObject({ aud: 'user-data-export', kiloUserId: 'user-id' });
    }
  );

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
