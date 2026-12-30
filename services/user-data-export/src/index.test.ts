import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  STS_ISSUERS,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
} from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import type { BundleBinding } from '@kilocode/secrets-client';
import { RESOURCE_METADATA_PATH } from '@kilocode/worker-uts-auth';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { USER_DATA_EXPORT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { ExportEnv } from './worker';
import worker, { __test__ } from './index';
import { dispatchExport } from './dispatch';
import { USER_DATA_EXPORT_UTS_ROUTES, userDataExportGate } from './uts-route';
import {
  EXPORT_DISPATCH_TARGET_HEADER,
  mintExportDispatchTarget,
} from '@kilocode/worker-utils/export-dispatch-target';
import { testSts } from './sts-test-fixture';

const { claimOutboxGeneration, completeOutboxClaim, releaseOutboxClaim, readyObject } = vi.hoisted(
  () => ({
    claimOutboxGeneration: vi.fn(),
    completeOutboxClaim: vi.fn(),
    releaseOutboxClaim: vi.fn(),
    readyObject: vi.fn(),
  })
);
vi.mock('./databases', () => ({
  createStateDb: () => ({
    claimOutboxGeneration,
    completeOutboxClaim,
    releaseOutboxClaim,
    readyObject,
  }),
}));

const claim = { id: 'outbox-id', version: 'fixture-version' };

function unexpectedBindingCall(): never {
  throw new Error('unexpected platform binding call');
}

function exportEnv(overrides: Partial<ExportEnv> = {}): ExportEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
    PRIMARY_STATE_DB: { connectionString: 'postgres://state.invalid/export_fixture' },
    EXPORT_WAREHOUSE_DB: { connectionString: 'postgres://warehouse.invalid/export_fixture' },
    EXPORT_BUCKET: {
      head: unexpectedBindingCall,
      get: unexpectedBindingCall,
      put: unexpectedBindingCall,
      createMultipartUpload: unexpectedBindingCall,
      resumeMultipartUpload: unexpectedBindingCall,
      delete: unexpectedBindingCall,
      list: unexpectedBindingCall,
    },
    EXPORT_QUEUE: {
      metrics: unexpectedBindingCall,
      send: unexpectedBindingCall,
      sendBatch: unexpectedBindingCall,
    },
    API_REQUEST_LOG_BUCKET: {
      get: unexpectedBindingCall,
      head: unexpectedBindingCall,
      put: unexpectedBindingCall,
      delete: unexpectedBindingCall,
      list: unexpectedBindingCall,
    } as unknown as R2Bucket,
    SESSION_INGEST: {
      fetch: unexpectedBindingCall,
      connect: unexpectedBindingCall,
    } as unknown as Fetcher,
    R2_ACCOUNT_ID: 'synthetic-export',
    R2_BUCKET_NAME: 'fixture-export',
    ...overrides,
  };
}

function invocationContext() {
  // The tests only read `waitUntil`; the rest of the platform context is never exercised.
  return {
    waitUntil: vi.fn<(work: Promise<unknown>) => void>(),
    passThroughOnException: unexpectedBindingCall,
    props: undefined,
  } as unknown as ExecutionContext;
}

/**
 * One STS signing key for this file: the receiver's verifier caches the first key set it reads,
 * so every token here comes from the same pair.
 */
let serviceSigning:
  | Promise<{
      privateKey: CryptoKey;
      kid: string;
      keySet: { keys: Record<string, unknown>[] };
    }>
  | undefined;

function serviceSigningKeys() {
  serviceSigning ??= (async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    const key = await exportJWK(publicKey);
    const kid = await calculateJwkThumbprint(key);
    return { privateKey, kid, keySet: { keys: [{ ...key, kid, alg: 'EdDSA', use: 'sig' }] } };
  })();
  return serviceSigning;
}

/** A Web STS service token for the download route, with the key set its verifier reads. */
async function serviceToken(scope: string = STS_USER_DATA_EXPORT_DOWNLOAD.scope): Promise<string> {
  const { privateKey, kid, keySet } = await serviceSigningKeys();
  const issuer = STS_ISSUERS.production;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = input instanceof Request ? input.url : String(input);
    return url === `${issuer}/.well-known/jwks.json`
      ? Response.json(keySet)
      : new Response('unexpected', { status: 599 });
  });
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: STS_USER_DATA_EXPORT_DISPATCH.audience,
    sub: 'service:web',
    client_id: 'web',
    exp: now + 300,
    iat: now,
    jti: crypto.randomUUID(),
    scope,
    req: 'web',
    env: 'production',
  })
    .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
    .sign(privateKey);
}

describe('download URL expiration', () => {
  const now = Date.parse('2026-08-09T03:00:00.000Z');

  it('uses five minutes when the export remains available longer', () => {
    expect(__test__.downloadExpiration('2026-08-09T04:00:00.000Z', now)).toEqual({
      signedAt: now,
      expiresIn: 300,
      expiresAt: '2026-08-09T03:05:00.000Z',
    });
  });

  it('does not outlive the export retention deadline', () => {
    expect(__test__.downloadExpiration('2026-08-09T03:01:00.000Z', now)).toEqual({
      signedAt: now,
      expiresIn: 60,
      expiresAt: '2026-08-09T03:01:00.000Z',
    });
    expect(__test__.downloadExpiration('2026-08-09T02:59:59.000Z', now)).toBeNull();
  });

  it('checks the precise remainder and dates the signature from its second', () => {
    const deadline = '2026-08-09T03:04:50.000Z';
    expect(
      __test__.downloadExpiration(deadline, Date.parse('2026-08-09T03:04:49.999Z'))
    ).toBeNull();
    expect(__test__.downloadExpiration(deadline, Date.parse('2026-08-09T03:04:49.000Z'))).toEqual({
      signedAt: Date.parse('2026-08-09T03:04:49.000Z'),
      expiresIn: 1,
      expiresAt: deadline,
    });
    expect(__test__.downloadExpiration(deadline, Date.parse('2026-08-09T03:04:48.999Z'))).toEqual({
      signedAt: Date.parse('2026-08-09T03:04:48.000Z'),
      expiresIn: 2,
      expiresAt: deadline,
    });
  });
});

describe('internal request parsing', () => {
  it('rejects chunked bodies larger than 16 KiB without relying on content-length', async () => {
    const request = new Request('https://worker.local/internal', {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('x'.repeat(16_385)));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    await expect(__test__.readJson(request)).rejects.toThrow('Request body is too large');
  });
});

describe('export HTTP status semantics', () => {
  const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
  const userId = 'fixture-export-owner';
  const nextAuth = 'fixture-nextauth-secret-that-is-long-enough';

  async function authenticatedRequest(body: string) {
    const env = exportEnv({
      STS: testSts({
        NEXTAUTH_SECRET: nextAuth,
        R2_ACCESS_KEY_ID: 'fixture-serving-id',
        R2_SECRET_ACCESS_KEY: 'fixture-serving-key',
      }),
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://worker.test',
    });
    const service = await serviceToken();
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: nextAuth,
      expiresInSeconds: 300,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    const request = new Request('https://worker.test/internal/exports/download', {
      method: 'POST',
      headers: {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${service}`,
        authorization: `Bearer ${token}`,
      },
      body,
    });
    return { request, env };
  }

  afterEach(() => {
    readyObject.mockReset();
    vi.restoreAllMocks();
  });

  it('returns 413 for an oversized body', async () => {
    const { request, env } = await authenticatedRequest('x'.repeat(16_385));
    const response = await worker.fetch(request, env, invocationContext());
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Request body is too large' });
  });

  it('keeps 400 for malformed JSON', async () => {
    const { request, env } = await authenticatedRequest('{');
    const response = await worker.fetch(request, env, invocationContext());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid request' });
  });

  it('returns 503 with Retry-After when the state database lookup fails', async () => {
    const { request, env } = await authenticatedRequest(JSON.stringify({ version: 1, exportId }));
    readyObject.mockRejectedValueOnce(new Error('state database connection refused'));
    const response = await worker.fetch(request, env, invocationContext());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ error: 'Export unavailable' });
    expect(body).not.toContain('connection refused');
  });

  it('returns 500 with a redacted envelope for unexpected server errors', async () => {
    const { request, env } = await authenticatedRequest(JSON.stringify({ version: 1, exportId }));
    readyObject.mockResolvedValueOnce({
      get r2_object_key(): string {
        throw new Error('secret signing detail');
      },
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    const response = await worker.fetch(request, env, invocationContext());
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ error: 'Internal server error' });
    expect(body).not.toContain('secret signing detail');
  });
});

describe('dispatch authorization', () => {
  const message = {
    version: 1,
    operation: 'generate',
    exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
    generation: 0,
  } as const;

  it("does not enqueue or acknowledge another user's export", async () => {
    const state = {
      claimOutboxGeneration: vi.fn().mockResolvedValue(null),
      completeOutboxClaim: vi.fn(),
      releaseOutboxClaim: vi.fn(),
    };
    const queue = { send: vi.fn() };

    await expect(
      dispatchExport(message, { kind: 'user', kiloUserId: 'other-user' }, state, queue)
    ).resolves.toBe('not_found');
    expect(state.claimOutboxGeneration).toHaveBeenCalledWith({
      exportId: message.exportId,
      generation: message.generation,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'other-user' },
    });
    expect(queue.send).not.toHaveBeenCalled();
  });

  it('enqueues an owned export without putting the assertion in the message', async () => {
    const state = {
      claimOutboxGeneration: vi.fn().mockResolvedValue(claim),
      completeOutboxClaim: vi.fn(),
      releaseOutboxClaim: vi.fn(),
    };
    const queue = { send: vi.fn() };

    await expect(
      dispatchExport(
        message,
        { kind: 'user', kiloUserId: 'owner-user', personalOnly: true },
        state,
        queue
      )
    ).resolves.toBe('accepted');
    expect(queue.send).toHaveBeenCalledWith(message);
    expect(state.completeOutboxClaim).toHaveBeenCalledExactlyOnceWith(claim);
    expect(state.claimOutboxGeneration).toHaveBeenCalledWith({
      exportId: message.exportId,
      generation: message.generation,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'owner-user', personalOnly: true },
    });
  });

  it('releases the claim when the queue refuses the send', async () => {
    const state = {
      claimOutboxGeneration: vi.fn().mockResolvedValue(claim),
      completeOutboxClaim: vi.fn(),
      releaseOutboxClaim: vi.fn(),
    };
    const queue = { send: vi.fn().mockRejectedValue(new Error('synthetic queue outage')) };

    await expect(dispatchExport(message, { kind: 'service' }, state, queue)).resolves.toBe(
      'unavailable'
    );
    expect(state.releaseOutboxClaim).toHaveBeenCalledExactlyOnceWith(claim);
    expect(state.completeOutboxClaim).not.toHaveBeenCalled();
  });
});

describe('authentication contract', () => {
  const origin = 'https://worker.test';
  const stsEnv = (overrides: Partial<ExportEnv> = {}) =>
    exportEnv({
      STS: testSts({ NEXTAUTH_SECRET: 'assertion-key' }),
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: origin,
      ...overrides,
    });
  const request = (path: string, headers: Record<string, string>) =>
    new Request(`${origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses the retired shared key without reading a secret', async () => {
    const sts = testSts({ INTERNAL_API_SECRET: 'stored-value', NEXTAUTH_SECRET: 'assertion-key' });
    const getBundle = vi.fn(sts.getBundle);
    const response = await worker.fetch(
      request('/internal/exports/dispatch', {
        'x-internal-api-key': 'stored-value',
        authorization: 'Bearer assertion',
      }),
      stsEnv({ STS: { ...sts, getBundle } })
    );

    expect(response.status).toBe(401);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('answers 404 for a path outside the user routes', async () => {
    const response = await worker.fetch(
      request('/internal/exports/unknown', { authorization: 'Bearer assertion' }),
      stsEnv()
    );

    expect(response.status).toBe(404);
  });

  it('reports an unavailable assertion secret as a dependency failure', async () => {
    const service = await serviceToken(STS_USER_DATA_EXPORT_DISPATCH.scope);
    const response = await worker.fetch(
      request('/internal/exports/dispatch', {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${service}`,
        authorization: 'Bearer assertion',
      }),
      exportEnv({
        STS: testSts({}),
        STS_ENVIRONMENT: 'production',
        STS_RESOURCE_ORIGIN: origin,
      })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
  });

  it('attributes an STS admission failure without leaking the raw error', async () => {
    const rawMessage = 'raw admission failure detail';
    const failing = request('/internal/exports/dispatch', {
      authorization: 'Bearer synthetic-service',
    });
    Object.defineProperty(failing, 'headers', {
      value: {
        has() {
          throw new Error(rawMessage);
        },
        get() {
          throw new Error(rawMessage);
        },
      } as unknown as Headers,
    });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await worker.fetch(failing, stsEnv(), invocationContext());

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(await response.json()).toEqual({ error: 'Authentication unavailable' });
    const lines = errorLog.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record).toMatchObject({
      event: 'export_http_auth_unavailable',
      service: 'user-data-export',
      method: 'POST',
      path: '/internal/exports/dispatch',
      reason: 'sts_admission_failed',
      errorName: 'Error',
    });
    expect(record).not.toHaveProperty('secretReason');
    expect(record).not.toHaveProperty('failureCode');
    expect(record).not.toHaveProperty('retryable');
    expect(lines[0]).not.toContain(rawMessage);
  });

  it('attributes a missing legacy secret with bounded secret metadata', async () => {
    const service = await serviceToken(STS_USER_DATA_EXPORT_DISPATCH.scope);
    const sts = testSts({});
    const env = stsEnv({
      STS: {
        ...sts,
        getBundle: vi.fn<BundleBinding['getBundle']>().mockResolvedValue({
          status: 'ok',
          workload: 'user-data-export',
          environment: 'production',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-11-27T00:00:00.000Z',
          secrets: {},
          missing: ['NEXTAUTH_SECRET'],
        }),
      },
    });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await worker.fetch(
      request('/internal/exports/dispatch', {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${service}`,
        authorization: 'Bearer synthetic-legacy-assertion',
      }),
      env,
      invocationContext()
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(await response.json()).toEqual({ error: 'Authentication unavailable' });
    const lines = errorLog.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record).toMatchObject({
      event: 'export_http_auth_unavailable',
      service: 'user-data-export',
      method: 'POST',
      path: '/internal/exports/dispatch',
      reason: 'legacy_secret_read_failed',
      errorName: 'SecretUnavailableError',
      secretReason: 'missing',
      failureCode: 'configuration',
      retryable: false,
    });
    expect(lines[0]).not.toContain('is missing from the bundle');
  });

  it('attributes a missing STS binding in the legacy secret read', async () => {
    const service = await serviceToken(STS_USER_DATA_EXPORT_DISPATCH.scope);
    const env = exportEnv({
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: origin,
    });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await worker.fetch(
      request('/internal/exports/dispatch', {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${service}`,
        authorization: 'Bearer synthetic-legacy-assertion',
      }),
      env,
      invocationContext()
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(await response.json()).toEqual({ error: 'Authentication unavailable' });
    const lines = errorLog.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record).toMatchObject({
      event: 'export_http_auth_unavailable',
      service: 'user-data-export',
      method: 'POST',
      path: '/internal/exports/dispatch',
      reason: 'legacy_secret_read_failed',
      errorName: 'Error',
    });
    expect(record).not.toHaveProperty('secretReason');
    expect(record).not.toHaveProperty('failureCode');
    expect(record).not.toHaveProperty('retryable');
    expect(lines[0]).not.toContain('the STS service binding is missing');
  });
});

describe('export service and user credentials', () => {
  // The isolate's verifier keeps the first feed binding it sees.
  let uts: UtsFixture;
  beforeAll(async () => {
    uts = await createUtsFixture();
  });

  afterEach(() => {
    claimOutboxGeneration.mockReset();
    completeOutboxClaim.mockReset();
    releaseOutboxClaim.mockReset();
    readyObject.mockReset();
    vi.restoreAllMocks();
  });

  /** The `resource_metadata` challenge parameter derived from the served UTS metadata. */
  async function servedResourceMetadataChallenge(): Promise<string> {
    const metadata = userDataExportGate.metadata({ environment: uts.environment, feed: uts.feed });
    const { resource } = (await metadata.json()) as { resource: string };
    return `resource_metadata="${resource}${RESOURCE_METADATA_PATH}"`;
  }

  async function fixture(environment: 'development' | 'production' = 'development') {
    const origin = `https://${crypto.randomUUID()}.export-verifier.test`;
    const issuer = STS_ISSUERS[environment];
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    const key = await exportJWK(publicKey);
    const kid = await calculateJwkThumbprint(key);
    const keySet = { keys: [{ ...key, kid, alg: 'EdDSA', use: 'sig' }] };
    const now = Math.floor(Date.now() / 1000);
    const mint = (scope: string, workload = 'web') =>
      new SignJWT({
        iss: issuer,
        aud: STS_USER_DATA_EXPORT_DISPATCH.audience,
        sub: `service:${workload}`,
        client_id: workload,
        exp: now + 300,
        iat: now,
        jti: crypto.randomUUID(),
        scope,
        req: workload,
        env: environment,
      })
        .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
        .sign(privateKey);
    const nextAuth = 'synthetic-nextauth-for-export-wire-test';
    async function assertion(userId: string): Promise<string> {
      const { token } = await signKiloToken({
        userId,
        pepper: null,
        secret: nextAuth,
        expiresInSeconds: 300,
        audience: USER_DATA_EXPORT_AUDIENCE,
      });
      return token;
    }
    const dispatchTarget = (
      bearer: string,
      exportId: string,
      generation: number,
      secret = nextAuth
    ) => {
      const { sub: kiloUserId, jti: utsJti } = decodeJwt(bearer);
      if (!kiloUserId || !utsJti) throw new Error('Fixture bearer is missing its subject or jti');
      return mintExportDispatchTarget({
        kiloUserId,
        utsJti,
        exportId,
        generation,
        secret,
      });
    };
    const sharedKey = 'synthetic-shared-key';
    const legacyRead = vi.fn().mockResolvedValue(sharedKey);
    const retiredBinding = { INTERNAL_API_SECRET: { get: legacyRead } };
    const sts = testSts({
      INTERNAL_API_SECRET: sharedKey,
      NEXTAUTH_SECRET: nextAuth,
      USER_DATA_EXPORT_DISPATCH_SECRET: 'synthetic-dedicated-dispatch-secret',
    });
    const bundleRead = vi.spyOn(sts, 'getBundle');
    const env = exportEnv({
      ...retiredBinding,
      STS: sts,
      WORKER_ENV: environment,
      STS_ENVIRONMENT: environment,
      STS_RESOURCE_ORIGIN: origin,
    });
    const webDispatch = await mint(STS_USER_DATA_EXPORT_DISPATCH.scope);
    const webDownload = await mint(STS_USER_DATA_EXPORT_DOWNLOAD.scope);
    const otherDispatch = await mint(STS_USER_DATA_EXPORT_DISPATCH.scope, 'other-worker');
    function send(
      operation: 'dispatch' | 'download',
      service: string | undefined,
      userProof: string | undefined,
      options: {
        legacy?: boolean;
        body?: object;
        env?: Partial<ExportEnv>;
        ctx?: ExecutionContext;
        headers?: Record<string, string>;
      } = {}
    ) {
      const headers = new Headers(options.headers);
      if (service !== undefined) {
        headers.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, `Bearer ${service}`);
      }
      if (userProof !== undefined) headers.set('authorization', `Bearer ${userProof}`);
      if (options.legacy) headers.set('x-internal-api-key', sharedKey);
      return worker.fetch(
        new Request(`${origin}/internal/exports/${operation}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(options.body ?? {}),
        }),
        { ...env, ...options.env },
        options.ctx ?? invocationContext()
      );
    }

    const fetchKeys = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (
        String(input instanceof Request ? input.url : input) !== `${issuer}/.well-known/jwks.json`
      ) {
        return unexpectedBindingCall();
      }
      return Response.json(keySet);
    });
    return {
      assertion,
      dispatchTarget,
      nextAuth,
      legacyRead,
      bundleRead,
      webDispatch,
      webDownload,
      otherDispatch,
      send,
      fetchKeys,
    };
  }

  it('requires a scoped STS service token and an independent user proof', async () => {
    const { assertion, legacyRead, webDispatch, webDownload, otherDispatch, send, fetchKeys } =
      await fixture();
    const user = await assertion('synthetic-export-owner');
    const legacy = await send('dispatch', undefined, user, { legacy: true });
    expect(legacy.status).toBe(401);
    expect(legacy.headers.get('www-authenticate')).toContain('Bearer');
    expect(fetchKeys).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
    const dualSts = await send('dispatch', webDispatch, user);
    const strict = await send('download', webDownload, user);
    expect(await dualSts.json()).toEqual({ error: 'Invalid export dispatch' });
    expect(await strict.json()).toEqual({ error: 'Invalid download request' });
    const refused = await Promise.all([
      send('download', webDispatch, user),
      send('dispatch', otherDispatch, user),
      send('dispatch', webDispatch, undefined),
      send('dispatch', webDispatch, webDispatch),
      send('dispatch', undefined, user, { legacy: true }),
    ]);
    expect(refused.map(response => response.status)).toEqual([403, 403, 401, 500, 401]);
    // Two credentials are malformed, never decided by the weaker one.
    const mixed = await send('dispatch', webDispatch, user, { legacy: true });
    expect(mixed.status).toBe(400);
    expect(mixed.headers.get('www-authenticate')).toContain('error="invalid_request"');
    expect(await mixed.json()).toEqual({ error: 'invalid_request' });
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('challenges user-proof 401s without UTS metadata using a bare Bearer challenge', async () => {
    const { send, webDispatch } = await fixture();
    const expectUnauthorized = async (response: Response, challenge: string) => {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(challenge);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    };

    await expectUnauthorized(await send('dispatch', webDispatch, undefined), 'Bearer');
    await expectUnauthorized(
      await send('dispatch', webDispatch, undefined, {
        headers: { authorization: 'Basic not-a-bearer' },
      }),
      'Bearer'
    );
    await expectUnauthorized(
      await send('dispatch', webDispatch, 'not-a-valid-legacy-assertion'),
      'Bearer error="invalid_token"'
    );
  });

  it('advertises served UTS metadata in user-proof 401 challenges', async () => {
    const { send, webDispatch } = await fixture();
    const env = { WORKER_ENV: uts.environment, UTS_FEED: uts.feed };
    const resourceMetadata = await servedResourceMetadataChallenge();
    const expectUnauthorized = async (response: Response, challenge: string) => {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(challenge);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    };
    const now = Math.floor(Date.now() / 1000);
    const outOfBoundsUts = await uts.mint({
      aud: USER_DATA_EXPORT_AUDIENCE,
      scope: USER_DATA_EXPORT_UTS_ROUTES.dispatch.scope,
      sub: 'uts-owner',
      client_id: 'kilo-web',
      iat: now + 45,
      exp: now + 100,
    });

    await expectUnauthorized(
      await send('dispatch', webDispatch, undefined, { env }),
      `Bearer ${resourceMetadata}`
    );
    await expectUnauthorized(
      await send('dispatch', webDispatch, undefined, {
        env,
        headers: { authorization: 'Basic not-a-bearer' },
      }),
      `Bearer ${resourceMetadata}`
    );
    await expectUnauthorized(
      await send('dispatch', webDispatch, 'not-a-valid-legacy-assertion', { env }),
      `Bearer error="invalid_token", ${resourceMetadata}`
    );
    await expectUnauthorized(
      await send('dispatch', webDispatch, outOfBoundsUts, { env }),
      `Bearer error="invalid_token", ${resourceMetadata}`
    );
  });

  it('requires the STS token in production and never admits the retired shared key', async () => {
    const { assertion, legacyRead, bundleRead, webDispatch, send } = await fixture('production');
    const user = await assertion('synthetic-export-owner');

    // The retired shared key is refused without reading either the Secrets Store copy or the STS
    // bundle.
    const legacy = await send('dispatch', undefined, user, { legacy: true });
    expect(legacy.status).toBe(401);
    expect(legacyRead).not.toHaveBeenCalled();
    expect(bundleRead).not.toHaveBeenCalled();

    // The scoped STS token is admitted; the independent owner assertion is still required.
    const sts = await send('dispatch', webDispatch, user);
    expect(await sts.json()).toEqual({ error: 'Invalid export dispatch' });
    const withoutSts = await send('dispatch', undefined, user);
    expect(withoutSts.status).toBe(401);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('advertises the pinned STS discovery', async () => {
    const origin = `https://${crypto.randomUUID()}.export-verifier.test`;
    const response = await worker.fetch(
      new Request(`${origin}/.well-known/oauth-protected-resource/internal/exports`),
      exportEnv({
        WORKER_ENV: 'production',
        STS_ENVIRONMENT: 'production',
        STS_RESOURCE_ORIGIN: origin,
      })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      resource: `${origin}/internal/exports`,
      authorization_servers: [STS_ISSUERS.production],
    });
    expect(body).not.toHaveProperty('bearer_methods_supported');
  });

  it('enqueues only for the export owner under the same signed Web dispatch proof', async () => {
    const { assertion, legacyRead, send, webDispatch } = await fixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const message = { version: 1, operation: 'generate', exportId, generation: 0 };
    const enqueue = vi.fn().mockResolvedValue(undefined);
    releaseOutboxClaim.mockResolvedValue(undefined);
    claimOutboxGeneration.mockImplementation(async ({ exportId: id, generation, caller }) =>
      caller.kind === 'user' &&
      caller.personalOnly !== true &&
      id === exportId &&
      generation === 0 &&
      caller.kiloUserId === 'owner'
        ? claim
        : null
    );
    const options = {
      body: message,
      env: { EXPORT_QUEUE: { ...exportEnv().EXPORT_QUEUE, send: enqueue } },
    };

    const wrong = await send('dispatch', webDispatch, await assertion('other'), options);
    expect(wrong.status).toBe(404);
    expect(claimOutboxGeneration).toHaveBeenLastCalledWith({
      exportId,
      generation: 0,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'other' },
    });
    expect(enqueue).not.toHaveBeenCalled();

    const right = await send('dispatch', webDispatch, await assertion('owner'), options);
    expect(right.status).toBe(202);
    expect(claimOutboxGeneration).toHaveBeenLastCalledWith({
      exportId,
      generation: 0,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'owner' },
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(message);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('dispatches only for the signed UTS owner of a personal export', async () => {
    const { send, webDispatch, legacyRead, dispatchTarget } = await fixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const message = { version: 1, operation: 'generate', exportId, generation: 0 };
    const enqueue = vi.fn().mockResolvedValue(undefined);
    releaseOutboxClaim.mockResolvedValue(undefined);
    claimOutboxGeneration.mockImplementation(async ({ exportId: id, generation, caller }) =>
      caller.kind === 'user' &&
      caller.personalOnly === true &&
      id === exportId &&
      generation === 0 &&
      caller.kiloUserId === 'uts-owner'
        ? claim
        : null
    );
    const options = {
      body: message,
      env: {
        WORKER_ENV: uts.environment,
        UTS_FEED: uts.feed,
        EXPORT_QUEUE: { ...exportEnv().EXPORT_QUEUE, send: enqueue },
      },
    };
    const now = Math.floor(Date.now() / 1000);
    const token = (sub: string) =>
      uts.mint({
        aud: USER_DATA_EXPORT_AUDIENCE,
        scope: USER_DATA_EXPORT_UTS_ROUTES.dispatch.scope,
        sub,
        client_id: 'kilo-web',
        iat: now,
        exp: now + 300,
      });

    const otherBearer = await token('other');
    const wrong = await send('dispatch', webDispatch, otherBearer, {
      ...options,
      headers: {
        [EXPORT_DISPATCH_TARGET_HEADER]: await dispatchTarget(otherBearer, exportId, 0),
      },
    });
    expect(wrong.status).toBe(404);
    expect(claimOutboxGeneration).toHaveBeenLastCalledWith({
      exportId,
      generation: 0,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'other', personalOnly: true },
    });
    expect(enqueue).not.toHaveBeenCalled();

    const ownerBearer = await token('uts-owner');
    const dedicated = 'synthetic-dedicated-dispatch-secret';
    const right = await send('dispatch', webDispatch, ownerBearer, {
      ...options,
      env: { ...options.env, STS: testSts({ USER_DATA_EXPORT_DISPATCH_SECRET: dedicated }) },
      headers: {
        [EXPORT_DISPATCH_TARGET_HEADER]: await dispatchTarget(ownerBearer, exportId, 0, dedicated),
      },
    });
    expect(right.status).toBe(202);
    expect(claimOutboxGeneration).toHaveBeenLastCalledWith({
      exportId,
      generation: 0,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'uts-owner', personalOnly: true },
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(message);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('refuses a signed target presented with another body or the same user’s other bearer', async () => {
    const { send, webDispatch, dispatchTarget } = await fixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      aud: USER_DATA_EXPORT_AUDIENCE,
      scope: USER_DATA_EXPORT_UTS_ROUTES.dispatch.scope,
      sub: 'uts-owner',
      client_id: 'kilo-web',
      iat: now,
      exp: now + 300,
    };
    const bearer = await uts.mint(claims);
    const otherBearer = await uts.mint(claims);
    const fixed = await dispatchTarget(bearer, exportId, 4);
    const requestBody = { version: 1, operation: 'generate', exportId, generation: 4 };
    const env = {
      WORKER_ENV: uts.environment,
      UTS_FEED: uts.feed,
    };
    const resourceMetadata = await servedResourceMetadataChallenge();
    for (const [proof, body] of [
      [bearer, { ...requestBody, generation: 5 }],
      [bearer, { ...requestBody, exportId: '3f5f42d0-92e2-4c1e-a9a3-6b7e2adf1b77' }],
      [otherBearer, requestBody],
    ] as const) {
      const response = await send('dispatch', webDispatch, proof, {
        body,
        env,
        headers: { [EXPORT_DISPATCH_TARGET_HEADER]: fixed },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        `Bearer error="invalid_token", ${resourceMetadata}`
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    }
    expect(claimOutboxGeneration).not.toHaveBeenCalled();

    claimOutboxGeneration.mockResolvedValue(null);
    const matched = await send('dispatch', webDispatch, bearer, {
      body: requestBody,
      env,
      headers: { [EXPORT_DISPATCH_TARGET_HEADER]: fixed },
    });
    expect(matched.status).toBe(404);
    expect(claimOutboxGeneration).toHaveBeenCalledExactlyOnceWith({
      exportId,
      generation: 4,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'uts-owner', personalOnly: true },
    });
  });

  it('signs only for the export owner under the same signed Web download proof', async () => {
    const { assertion, legacyRead, nextAuth, send, webDownload } = await fixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    readyObject.mockImplementation(async (id, userId) =>
      id === exportId && userId === 'owner'
        ? {
            r2_object_key: 'fixture-object',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          }
        : null
    );
    const options = { body: { version: 1, exportId } };

    const wrong = await send('download', webDownload, await assertion('other'), options);
    expect(wrong.status).toBe(404);
    expect(readyObject).toHaveBeenLastCalledWith(exportId, 'other');
    // The fixture bundle has no signing credentials; a non-owner stops before needing them.

    const right = await send('download', webDownload, await assertion('owner'), {
      ...options,
      env: {
        STS: testSts({
          NEXTAUTH_SECRET: nextAuth,
          R2_ACCESS_KEY_ID: 'fixture-serving-id',
          R2_SECRET_ACCESS_KEY: 'fixture-serving-key',
        }),
      },
    });
    expect(right.status).toBe(200);
    expect(readyObject).toHaveBeenLastCalledWith(exportId, 'owner');
    const { downloadUrl } = (await right.json()) as { downloadUrl: string };
    const signedUrl = new URL(downloadUrl);
    expect(signedUrl.pathname).toBe('/fixture-export/fixture-object');
    expect(signedUrl.searchParams.get('X-Amz-Credential')).toMatch(/^fixture-serving-id\//);
    expect(legacyRead).not.toHaveBeenCalled();
  });
});

describe('export download signing', () => {
  afterEach(() => {
    vi.useRealTimers();
    readyObject.mockReset();
    vi.restoreAllMocks();
  });

  async function pipelineDownload(exportExpiresAt: string, advanceClock: () => void) {
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const userId = 'fixture-export-owner';
    const nextAuth = 'fixture-nextauth-secret-that-is-long-enough';
    const env = exportEnv({
      STS: testSts({
        NEXTAUTH_SECRET: nextAuth,
        R2_ACCESS_KEY_ID: 'fixture-serving-id',
        R2_SECRET_ACCESS_KEY: 'fixture-serving-key',
      }),
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://worker.test',
    });
    const service = await serviceToken();
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: nextAuth,
      expiresInSeconds: 300,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    readyObject.mockImplementationOnce(async () => {
      advanceClock();
      return { r2_object_key: 'fixture-object', expires_at: exportExpiresAt };
    });
    const request = new Request('https://worker.test/internal/exports/download', {
      method: 'POST',
      headers: {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${service}`,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ version: 1, exportId }),
    });
    return { request, env, exportId };
  }

  it('dates the signature using the remaining export lifetime', async () => {
    const start = Date.parse('2026-08-09T03:00:00.000Z');
    const exportExpiresAt = new Date(start + 290_000).toISOString();
    vi.useFakeTimers({ now: start });
    const { request, env } = await pipelineDownload(exportExpiresAt, () => {
      vi.setSystemTime(start + 200_000);
    });
    const response = await worker.fetch(request, env, invocationContext());
    expect(response.status).toBe(200);
    const { downloadUrl, expiresAt } = (await response.json()) as {
      downloadUrl: string;
      expiresAt: string;
    };
    const signed = new URL(downloadUrl);
    const signedDate = signed.searchParams.get('X-Amz-Date');
    expect(signedDate).toBe('20260809T030320Z');
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('90');
    expect(expiresAt).toBe('2026-08-09T03:04:50.000Z');
    const isoDate = `${signedDate?.slice(0, 4)}-${signedDate?.slice(4, 6)}-${signedDate?.slice(
      6,
      8
    )}T${signedDate?.slice(9, 11)}:${signedDate?.slice(11, 13)}:${signedDate?.slice(13, 15)}Z`;
    expect(Date.parse(isoDate) + Number(signed.searchParams.get('X-Amz-Expires')) * 1000).toBe(
      Date.parse(expiresAt)
    );
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.parse(exportExpiresAt));
  });

  it('refuses when preparation leaves less than a second before expiry', async () => {
    const start = Date.parse('2026-08-09T03:00:00.000Z');
    const exportExpiresAt = new Date(start + 290_000).toISOString();
    vi.useFakeTimers({ now: start });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { request, env, exportId } = await pipelineDownload(exportExpiresAt, () => {
      vi.setSystemTime(Date.parse('2026-08-09T03:04:49.999Z'));
    });
    try {
      const response = await worker.fetch(request, env, invocationContext());
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Export not found' });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"event":"export_download_expired"')
      );
      expect(String(log.mock.calls[0]?.[0])).toContain(exportId);
    } finally {
      log.mockRestore();
    }
  });

  it('refuses a fractional retention deadline that leaves under a second after rounding', async () => {
    const start = Date.parse('2026-08-09T03:00:00.000Z');
    vi.useFakeTimers({ now: start });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { request, env, exportId } = await pipelineDownload('2026-08-09T03:04:50.999Z', () => {
      vi.setSystemTime(Date.parse('2026-08-09T03:04:49.999Z'));
    });
    try {
      const response = await worker.fetch(request, env, invocationContext());
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Export not found' });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"event":"export_download_expired"')
      );
      expect(String(log.mock.calls[0]?.[0])).toContain(exportId);
    } finally {
      log.mockRestore();
    }
  });

  it('refuses when the export expires before signing', async () => {
    const start = Date.parse('2026-08-09T03:00:00.000Z');
    const exportExpiresAt = new Date(start + 10_000).toISOString();
    vi.useFakeTimers({ now: start });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { request, env, exportId } = await pipelineDownload(exportExpiresAt, () => {
      vi.setSystemTime(start + 11_000);
    });
    try {
      const response = await worker.fetch(request, env, invocationContext());
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Export not found' });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"event":"export_download_expired"')
      );
      expect(String(log.mock.calls[0]?.[0])).toContain(exportId);
    } finally {
      log.mockRestore();
    }
  });

  it('signs the ready export with the R2 credentials from the STS bundle', async () => {
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const userId = 'fixture-export-owner';
    const nextAuth = 'fixture-nextauth-secret-that-is-long-enough';
    const getBundle = vi.fn<BundleBinding['getBundle']>().mockResolvedValue({
      status: 'ok',
      workload: 'user-data-export',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: {
        NEXTAUTH_SECRET: { value: nextAuth, version: 1 },
        R2_ACCESS_KEY_ID: { value: 'fixture-serving-id', version: 1 },
        R2_SECRET_ACCESS_KEY: { value: 'fixture-serving-key', version: 1 },
      },
      missing: [],
    });
    const mintTokens = vi.fn(unexpectedBindingCall);
    const env = exportEnv({
      STS: { getBundle, mintTokens },
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://worker.test',
    });
    const service = await serviceToken();
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: nextAuth,
      expiresInSeconds: 300,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    const request = new Request('https://worker.test/internal/exports/download', {
      method: 'POST',
      headers: {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${service}`,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ version: 1, exportId }),
    });
    readyObject.mockResolvedValueOnce({
      r2_object_key: 'fixture-object',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    const ctx = invocationContext();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const response = await worker.fetch(request, env, ctx);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(readyObject).toHaveBeenLastCalledWith(exportId, userId);
      const { downloadUrl } = (await response.json()) as { downloadUrl: string };
      const signedUrl = new URL(downloadUrl);
      expect(signedUrl.pathname).toBe('/fixture-export/fixture-object');
      expect(signedUrl.searchParams.get('X-Amz-Credential')).toMatch(/^fixture-serving-id\//);
      const jwksUrl = `${STS_ISSUERS.production}/.well-known/jwks.json`;
      const outbound = vi
        .mocked(globalThis.fetch)
        .mock.calls.map(([input]) => String(input instanceof Request ? input.url : input));
      expect(outbound.filter(url => url !== jwksUrl)).toEqual([]);
      expect(mintTokens).not.toHaveBeenCalled();
      expect(getBundle).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });
});

describe('client context on the unauthorized export log', () => {
  it('logs the ASN, country and network hash, never the address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const request = new Request('https://worker.test/internal/exports/download', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.77' },
      });
      Object.defineProperty(request, 'cf', { value: { asn: 64512, country: 'US' } });
      const pending: Promise<unknown>[] = [];
      const response = await worker.fetch(
        request,
        exportEnv({
          STS: testSts({ NEXTAUTH_SECRET: 'assertion-key' }),
          STS_ENVIRONMENT: 'production',
          STS_RESOURCE_ORIGIN: 'https://worker.test',
          CLIENT_GEO_HASH_KEY: 'geo-test-key',
        }),
        {
          waitUntil: (work: Promise<unknown>) => void pending.push(work),
        } as unknown as ExecutionContext
      );
      expect(response.status).toBe(401);
      await Promise.allSettled(pending);
      const line = warn.mock.calls
        .map(([value]) => String(value))
        .find(value => value.includes('export_http_unauthorized'));
      expect(line).toBeDefined();
      const record = JSON.parse(line ?? '{}');
      expect(record).toMatchObject({
        event: 'export_http_unauthorized',
        method: 'POST',
        path: '/internal/exports/download',
        cfAsn: 64512,
        cfCountry: 'US',
      });
      expect(record.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
      expect(line).not.toContain('203.0.113.77');
    } finally {
      warn.mockRestore();
    }
  });
});
