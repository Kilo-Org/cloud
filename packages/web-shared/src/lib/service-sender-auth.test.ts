import { describe, expect, test } from '@jest/globals';

jest.mock('./sts-service-tokens', () => {
  const actual = jest.requireActual<object>('./sts-service-tokens');
  return { ...actual, stsCallerToken: jest.fn() };
});

import { ServiceTokenError } from '@kilocode/service-token-client';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { stsCallerToken } from './sts-service-tokens';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
  ServiceSenderCredentialError,
  type VercelRuntime,
} from './service-sender-auth';

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
const PREVIEW = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' };
const VERCEL_DEVELOPMENT = { VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development' };
const LOCAL = {};
const HTTPS_URL = 'https://receiver.example.test';
const LOCAL_URL = 'http://localhost:8789';

const resolve = (auth: string | undefined, runtime: VercelRuntime, url = HTTPS_URL) =>
  resolveServiceSenderAuth({ auth, url, runtime });

describe('resolveServiceSenderAuth', () => {
  test.each([
    ['staging', STAGING],
    ['a preview', PREVIEW],
    ['Vercel development', VERCEL_DEVELOPMENT],
    ['a process outside Vercel', LOCAL],
  ])('unset, empty or legacy is legacy on %s', (_name, runtime) => {
    expect(resolve(undefined, runtime)).toEqual({ kind: 'legacy' });
    expect(resolve('', runtime)).toEqual({ kind: 'legacy' });
    expect(resolve('legacy', runtime)).toEqual({ kind: 'legacy' });
  });

  test.each([undefined, '', 'legacy', 'dual', 'STS', 'dual', 'true', 'off'])(
    'confirmed production forces sts whatever the switch says (%j)',
    auth => {
      expect(resolve(auth, PRODUCTION)).toEqual({ kind: 'sts', environment: 'production' });
    }
  );

  test.each(['dual', 'STS', 'Legacy', ' sts', 'sts ', 'true', 'off', 'binding'])(
    'refuses %j outside production',
    auth => {
      expect(resolve(auth, PREVIEW)).toEqual({ kind: 'refused', reason: 'invalid_auth' });
    }
  );

  test.each([
    ['staging', STAGING],
    ['a preview', PREVIEW],
    ['Vercel development', VERCEL_DEVELOPMENT],
  ])('explicit sts on %s is refused: no receiver verifies its tokens', (_name, runtime) => {
    expect(resolve('sts', runtime)).toEqual({ kind: 'refused', reason: 'sts_production_only' });
  });

  test('production sends a token only over https', () => {
    expect(resolve('sts', PRODUCTION)).toEqual({ kind: 'sts', environment: 'production' });
    for (const url of ['http://receiver.example.test', LOCAL_URL, '', 'not a url']) {
      expect(resolve('sts', PRODUCTION, url)).toEqual({ kind: 'refused', reason: 'insecure_url' });
    }
  });

  test('webOnly refuses sts outside the web build, and only there', () => {
    const previous = process.env.KILO_STS_WORKLOAD;
    try {
      process.env.KILO_STS_WORKLOAD = 'ai-gateway';
      expect(
        resolveServiceSenderAuth({
          auth: 'sts',
          url: HTTPS_URL,
          runtime: PRODUCTION,
          webOnly: true,
        })
      ).toEqual({ kind: 'refused', reason: 'not_web_workload' });
      // A legacy switch outside production keeps its rollback.
      expect(
        resolveServiceSenderAuth({
          auth: undefined,
          url: HTTPS_URL,
          runtime: PREVIEW,
          webOnly: true,
        })
      ).toEqual({ kind: 'legacy' });
      delete process.env.KILO_STS_WORKLOAD;
      expect(
        resolveServiceSenderAuth({
          auth: 'sts',
          url: HTTPS_URL,
          runtime: PRODUCTION,
          webOnly: true,
        })
      ).toEqual({ kind: 'sts', environment: 'production' });
    } finally {
      if (previous === undefined) delete process.env.KILO_STS_WORKLOAD;
      else process.env.KILO_STS_WORKLOAD = previous;
    }
  });

  test('local development sends a development token only to a loopback address', () => {
    for (const url of [LOCAL_URL, 'http://127.0.0.1:8800', 'http://[::1]:8800']) {
      expect(resolve('sts', LOCAL, url)).toEqual({ kind: 'sts', environment: 'development' });
    }
    for (const url of [HTTPS_URL, 'http://receiver.example.test', '']) {
      expect(resolve('sts', LOCAL, url)).toEqual({ kind: 'refused', reason: 'insecure_url' });
    }
  });

  test('a configured local STS sender never falls back to legacy for a remote destination', async () => {
    const runtime = { STS_URL: LOCAL_STS_ISSUER };
    expect(resolveServiceSenderAuth({ localSts: true, url: LOCAL_URL, runtime })).toEqual({
      kind: 'sts',
      environment: 'development',
    });

    const sender = resolveServiceSenderAuth({ localSts: true, url: HTTPS_URL, runtime });
    const legacyHeaders = jest.fn(async () => ({ 'X-Internal-Secret': 'legacy-secret' }));
    const mint = jest.mocked(stsCallerToken);
    await expect(
      serviceSenderHeaders({
        sender,
        variable: 'NOTIFICATIONS_WORKER_URL',
        label: 'notifications test sender',
        request: { audience: 'notifications', scope: 'notifications:internal.call' },
        legacyHeaders,
      })
    ).rejects.toMatchObject({ failure: { kind: 'refused', reason: 'insecure_url' } });
    expect(legacyHeaders).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });

  test('productionOrigin allows trailing slash and explicit :443, and rejects bare query or fragment', () => {
    for (const url of [HTTPS_URL, `${HTTPS_URL}/`, `${HTTPS_URL}:443`, `${HTTPS_URL}:443/`]) {
      expect(
        resolveServiceSenderAuth({
          auth: 'sts',
          url,
          productionOrigin: HTTPS_URL,
          runtime: PRODUCTION,
        })
      ).toEqual({ kind: 'sts', environment: 'production' });
    }
    for (const url of [
      `${HTTPS_URL}?`,
      `${HTTPS_URL}/?`,
      `${HTTPS_URL}#`,
      `${HTTPS_URL}/#`,
      `${HTTPS_URL}/path`,
      `https://user@receiver.example.test`,
    ]) {
      expect(
        resolveServiceSenderAuth({
          auth: 'sts',
          url,
          productionOrigin: HTTPS_URL,
          runtime: PRODUCTION,
        })
      ).toEqual({ kind: 'refused', reason: 'insecure_url' });
    }
  });
});

describe('serviceSenderHeaders', () => {
  const mint = jest.mocked(stsCallerToken);
  const request = { audience: 'notifications', scope: 'notifications:internal.call' };
  const legacyHeaders = async () => ({ 'X-Internal-Secret': 'legacy-secret' });

  const read = (sender: Parameters<typeof serviceSenderHeaders>[0]['sender']) =>
    serviceSenderHeaders({
      sender,
      variable: 'TEST_SENDER_AUTH',
      label: 'test sender',
      request,
      legacyHeaders,
    });

  const caught = async (sender: Parameters<typeof serviceSenderHeaders>[0]['sender']) => {
    try {
      await read(sender);
    } catch (error) {
      return error;
    }
    throw new Error('expected serviceSenderHeaders to reject');
  };

  test('a refused switch is a typed non-retryable failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const error = await caught({ kind: 'refused', reason: 'insecure_url' });
    expect(error).toBeInstanceOf(ServiceSenderCredentialError);
    expect((error as ServiceSenderCredentialError).failure).toEqual({
      kind: 'refused',
      reason: 'insecure_url',
    });
  });

  test('a failed mint is a typed retryable failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mint.mockRejectedValueOnce(
      new ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 5 },
        {
          audience: 'notifications',
          scope: 'notifications:internal.call',
        }
      )
    );
    const error = await caught({ kind: 'sts', environment: 'production' });
    expect((error as ServiceSenderCredentialError).failure).toEqual({
      kind: 'unavailable',
      reason: 'unavailable',
      code: 'upstream_unavailable',
    });
  });

  test('a timed-out mint keeps the timeout code', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mint.mockRejectedValueOnce(
      new ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 5, code: 'timeout' },
        {
          audience: 'notifications',
          scope: 'notifications:internal.call',
        }
      )
    );
    const error = await caught({ kind: 'sts', environment: 'production' });
    expect((error as ServiceSenderCredentialError).failure).toEqual({
      kind: 'unavailable',
      reason: 'unavailable',
      code: 'timeout',
    });
  });

  test('an STS denial is a typed non-retryable failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mint.mockRejectedValueOnce(
      new ServiceTokenError(
        { reason: 'denied', deniedReason: 'identity_rejected' },
        {
          audience: 'notifications',
          scope: 'notifications:internal.call',
        }
      )
    );
    const error = await caught({ kind: 'sts', environment: 'production' });
    expect((error as ServiceSenderCredentialError).failure).toEqual({
      kind: 'refused',
      reason: 'identity_rejected',
      code: 'denied',
    });
  });

  test('a legacy sender passes through the caller headers', async () => {
    await expect(read({ kind: 'legacy' })).resolves.toEqual({
      'X-Internal-Secret': 'legacy-secret',
    });
  });

  test('an STS token is presented as the bearer', async () => {
    mint.mockResolvedValueOnce('service-token');
    await expect(read({ kind: 'sts', environment: 'production' })).resolves.toEqual({
      Authorization: 'Bearer service-token',
    });
  });
});
