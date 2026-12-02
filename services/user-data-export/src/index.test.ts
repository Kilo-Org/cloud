import { afterEach, describe, expect, it, vi } from 'vitest';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  STS_ISSUERS,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
} from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import type { BundleBinding } from '@kilocode/secrets-client';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { USER_DATA_EXPORT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { ExportEnv } from './worker';
import worker, { __test__ } from './index';
import { USER_DATA_EXPORT_UTS_ROUTES } from './uts-route';
import {
  EXPORT_DISPATCH_TARGET_AUDIENCE,
  EXPORT_DISPATCH_TARGET_HEADER,
  EXPORT_DISPATCH_TARGET_TTL_SECONDS,
} from '@kilocode/worker-utils';

const { claimOutboxGeneration, releaseOutboxClaim, readyObject } = vi.hoisted(() => ({
  claimOutboxGeneration: vi.fn(),
  releaseOutboxClaim: vi.fn(),
  readyObject: vi.fn(),
}));
vi.mock('./databases', () => ({
  createStateDb: () => ({ claimOutboxGeneration, releaseOutboxClaim, readyObject }),
}));

function unexpectedBindingCall(): never {
  throw new Error('unexpected platform binding call');
}

function exportEnv(overrides: Partial<ExportEnv> = {}): ExportEnv {
  return {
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
    R2_ACCOUNT_ID: 'synthetic-export',
    R2_BUCKET_NAME: 'fixture-export',
    ...overrides,
  };
}

function invocationContext() {
  return {
    waitUntil: vi.fn<(work: Promise<unknown>) => void>(),
    passThroughOnException: unexpectedBindingCall,
    props: undefined,
  } satisfies ExecutionContext;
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

describe('dispatch authorization', () => {
  const message = {
    version: 1,
    operation: 'generate',
    exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
    generation: 0,
  } as const;

  it("does not enqueue or acknowledge another user's export", async () => {
    const state = {
      claimOutboxGeneration: vi.fn().mockResolvedValue(false),
      releaseOutboxClaim: vi.fn(),
    };
    const queue = { send: vi.fn() };

    await expect(
      __test__.dispatchExport(message, { kind: 'user', kiloUserId: 'other-user' }, state, queue)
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
      claimOutboxGeneration: vi.fn().mockResolvedValue(true),
      releaseOutboxClaim: vi.fn(),
    };
    const queue = { send: vi.fn() };

    await expect(
      __test__.dispatchExport(
        message,
        { kind: 'user', kiloUserId: 'owner-user', personalOnly: true },
        state,
        queue
      )
    ).resolves.toBe('accepted');
    expect(queue.send).toHaveBeenCalledWith(message);
    expect(state.claimOutboxGeneration).toHaveBeenCalledWith({
      exportId: message.exportId,
      generation: message.generation,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'owner-user', personalOnly: true },
    });
  });

  it('releases the claim when the queue refuses the send', async () => {
    const state = {
      claimOutboxGeneration: vi.fn().mockResolvedValue(true),
      releaseOutboxClaim: vi.fn(),
    };
    const queue = { send: vi.fn().mockRejectedValue(new Error('synthetic queue outage')) };

    await expect(__test__.dispatchExport(message, { kind: 'service' }, state, queue)).resolves.toBe(
      'unavailable'
    );
    expect(state.releaseOutboxClaim).toHaveBeenCalledWith(message.exportId, message.generation);
  });
});

describe('export service and user credentials', () => {
  afterEach(() => {
    claimOutboxGeneration.mockReset();
    releaseOutboxClaim.mockReset();
    readyObject.mockReset();
    vi.restoreAllMocks();
  });

  async function fixture() {
    const origin = `https://${crypto.randomUUID()}.export-verifier.test`;
    const issuer = STS_ISSUERS.staging;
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
        env: 'staging',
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
    async function dispatchTarget(
      kiloUserId: string,
      generation: number,
      targetExportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c'
    ): Promise<string> {
      const issuedAt = Math.floor(Date.now() / 1000);
      return new SignJWT({ kiloUserId, exportId: targetExportId, generation })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setAudience(EXPORT_DISPATCH_TARGET_AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + EXPORT_DISPATCH_TARGET_TTL_SECONDS)
        .sign(new TextEncoder().encode(nextAuth));
    }
    const sharedKey = 'synthetic-shared-key';
    const legacyRead = vi.fn().mockResolvedValue(sharedKey);
    const env = exportEnv({
      INTERNAL_API_SECRET: { get: legacyRead },
      NEXTAUTH_SECRET: nextAuth,
      STS_ENVIRONMENT: 'staging',
      STS_RESOURCE_ORIGIN: origin,
    });
    const webDispatch = await mint(STS_USER_DATA_EXPORT_DISPATCH.scope);
    const webDownload = await mint(STS_USER_DATA_EXPORT_DOWNLOAD.scope);
    const otherDispatch = await mint(STS_USER_DATA_EXPORT_DISPATCH.scope, 'other-worker');
    function send(
      operation: 'dispatch' | 'download',
      mode: string | undefined,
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
        { ...env, INTERNAL_CREDENTIAL_ACCEPT: mode, ...options.env },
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
      nextAuth,
      legacyRead,
      webDispatch,
      webDownload,
      otherDispatch,
      send,
      fetchKeys,
    };
  }

  it('requires independent route and user proofs in legacy, dual and STS-only modes', async () => {
    const { assertion, legacyRead, webDispatch, webDownload, otherDispatch, send, fetchKeys } =
      await fixture();
    const user = await assertion('synthetic-export-owner');
    const legacy = await send('dispatch', undefined, undefined, user, { legacy: true });
    const dualLegacy = await send('dispatch', 'legacy-and-sts', undefined, user, { legacy: true });
    expect(await legacy.json()).toEqual({ error: 'Invalid export dispatch' });
    expect(await dualLegacy.json()).toEqual({ error: 'Invalid export dispatch' });
    expect(fetchKeys).not.toHaveBeenCalled();
    expect(legacyRead).toHaveBeenCalledTimes(2);
    legacyRead.mockClear();

    const dualSts = await send('dispatch', 'legacy-and-sts', webDispatch, user);
    const strict = await send('download', 'sts-only', webDownload, user);
    expect(await dualSts.json()).toEqual({ error: 'Invalid export dispatch' });
    expect(await strict.json()).toEqual({ error: 'Invalid download request' });
    const refused = await Promise.all([
      send('download', 'sts-only', webDispatch, user),
      send('dispatch', 'sts-only', otherDispatch, user),
      send('dispatch', 'sts-only', webDispatch, undefined),
      send('dispatch', 'sts-only', webDispatch, webDispatch),
      send('dispatch', 'sts-only', undefined, user, { legacy: true }),
      send('dispatch', 'legacy-and-sts', webDispatch, user, { legacy: true }),
    ]);
    expect(refused.map(response => response.status)).toEqual([403, 403, 401, 401, 401, 400]);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('compares only the selected legacy user key when the service credential is STS', async () => {
    const { assertion, legacyRead, nextAuth, send, webDispatch } = await fixture();
    const getBundle = vi.fn<BundleBinding['getBundle']>().mockResolvedValue({
      status: 'ok',
      workload: 'user-data-export',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: { NEXTAUTH_SECRET: { value: nextAuth, version: 1 } },
      missing: [],
    });
    const ctx = invocationContext();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const response = await send('dispatch', 'sts-only', webDispatch, await assertion('owner'), {
      ctx,
      env: {
        SECRETS_SOURCE: 'secrets-store',
        SECRETS_COMPARE_ENABLED: 'true',
        STS: { getBundle, mintTokens: unexpectedBindingCall },
      },
    });
    expect(await response.json()).toEqual({ error: 'Invalid export dispatch' });
    await Promise.all(ctx.waitUntil.mock.calls.map(([work]) => work));
    expect(getBundle).toHaveBeenCalledOnce();
    expect(legacyRead).not.toHaveBeenCalled();
    expect(
      log.mock.calls.filter(([event]) => event === 'user_data_export_secrets_compare')
    ).toEqual([
      [
        'user_data_export_secrets_compare',
        { route: 'dispatch', secret: 'NEXTAUTH_SECRET', source: 'secrets-store', result: 'match' },
      ],
    ]);
  });

  it('enqueues only for the export owner under the same signed Web dispatch proof', async () => {
    const { assertion, legacyRead, send, webDispatch } = await fixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const message = { version: 1, operation: 'generate', exportId, generation: 0 };
    const enqueue = vi.fn().mockResolvedValue(undefined);
    releaseOutboxClaim.mockResolvedValue(undefined);
    claimOutboxGeneration.mockImplementation(
      async ({ exportId: id, generation, caller }) =>
        caller.kind === 'user' &&
        caller.personalOnly !== true &&
        id === exportId &&
        generation === 0 &&
        caller.kiloUserId === 'owner'
    );
    const options = {
      body: message,
      env: { EXPORT_QUEUE: { ...exportEnv().EXPORT_QUEUE, send: enqueue } },
    };

    const wrong = await send(
      'dispatch',
      'sts-only',
      webDispatch,
      await assertion('other'),
      options
    );
    expect(wrong.status).toBe(404);
    expect(claimOutboxGeneration).toHaveBeenLastCalledWith({
      exportId,
      generation: 0,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'other' },
    });
    expect(enqueue).not.toHaveBeenCalled();

    const right = await send(
      'dispatch',
      'sts-only',
      webDispatch,
      await assertion('owner'),
      options
    );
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

  it('dispatches the signed UTS owner only against a personal export, never with its own grant', async () => {
    const { send, webDispatch, legacyRead } = await fixture();
    const uts = await createUtsFixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const message = { version: 1, operation: 'generate', exportId, generation: 0 };
    const enqueue = vi.fn().mockResolvedValue(undefined);
    releaseOutboxClaim.mockResolvedValue(undefined);
    claimOutboxGeneration.mockImplementation(
      async ({ exportId: id, generation, caller }) =>
        caller.kind === 'user' &&
        caller.personalOnly === true &&
        id === exportId &&
        generation === 0 &&
        caller.kiloUserId === 'uts-owner'
    );
    const options = {
      body: message,
      env: {
        USER_BEARER_ACCEPT: 'legacy-and-uts',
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

    const wrong = await send('dispatch', 'sts-only', webDispatch, await token('other'), {
      ...options,
      headers: { [EXPORT_DISPATCH_TARGET_HEADER]: await dispatchTarget('other', 0) },
    });
    expect(wrong.status).toBe(404);
    expect(claimOutboxGeneration).toHaveBeenLastCalledWith({
      exportId,
      generation: 0,
      operation: 'generate',
      caller: { kind: 'user', kiloUserId: 'other', personalOnly: true },
    });
    expect(enqueue).not.toHaveBeenCalled();

    const right = await send('dispatch', 'sts-only', webDispatch, await token('uts-owner'), {
      ...options,
      headers: { [EXPORT_DISPATCH_TARGET_HEADER]: await dispatchTarget('uts-owner', 0) },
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

  it('refuses a UTS dispatch whose signed target names another generation before any state read', async () => {
    const { send, webDispatch } = await fixture();
    const uts = await createUtsFixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const now = Math.floor(Date.now() / 1000);
    const bearer = await uts.mint({
      aud: USER_DATA_EXPORT_AUDIENCE,
      scope: USER_DATA_EXPORT_UTS_ROUTES.dispatch.scope,
      sub: 'uts-owner',
      client_id: 'kilo-web',
      iat: now,
      exp: now + 300,
    });
    // One signed proof, kept fixed while the request body names other targets.
    const fixed = await dispatchTarget('uts-owner', 4);
    const env = {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      WORKER_ENV: uts.environment,
      UTS_FEED: uts.feed,
    };
    for (const body of [
      { version: 1, operation: 'generate', exportId, generation: 5 },
      {
        version: 1,
        operation: 'generate',
        exportId: '3f5f42d0-92e2-4c1e-a9a3-6b7e2adf1b77',
        generation: 4,
      },
    ]) {
      const response = await send('dispatch', 'sts-only', webDispatch, bearer, {
        body,
        env,
        headers: { [EXPORT_DISPATCH_TARGET_HEADER]: fixed },
      });
      expect(response.status).toBe(401);
    }
    expect(claimOutboxGeneration).not.toHaveBeenCalled();

    // The same proof for the generation it names is admitted, so the refusal is the target.
    const matched = await send('dispatch', 'sts-only', webDispatch, bearer, {
      body: { version: 1, operation: 'generate', exportId, generation: 4 },
      env,
      headers: { [EXPORT_DISPATCH_TARGET_HEADER]: fixed },
    });
    expect(matched.status).not.toBe(401);
    expect(claimOutboxGeneration).toHaveBeenCalledOnce();
  });

  it('signs only for the export owner under the same signed Web download proof', async () => {
    const { assertion, legacyRead, send, webDownload } = await fixture();
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const readSigningKey = vi.fn().mockResolvedValue('fixture-serving-key');
    readyObject.mockImplementation(async (id, userId) =>
      id === exportId && userId === 'owner'
        ? {
            r2_object_key: 'fixture-object',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          }
        : null
    );
    const options = {
      body: { version: 1, exportId },
      env: {
        R2_ACCESS_KEY_ID: 'fixture-serving-id',
        R2_SECRET_ACCESS_KEY: { get: readSigningKey },
      },
    };

    const wrong = await send(
      'download',
      'sts-only',
      webDownload,
      await assertion('other'),
      options
    );
    expect(wrong.status).toBe(404);
    expect(readyObject).toHaveBeenLastCalledWith(exportId, 'other');
    expect(readSigningKey).not.toHaveBeenCalled();

    const right = await send(
      'download',
      'sts-only',
      webDownload,
      await assertion('owner'),
      options
    );
    expect(right.status).toBe(200);
    expect(readyObject).toHaveBeenLastCalledWith(exportId, 'owner');
    expect(readSigningKey).toHaveBeenCalledOnce();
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
  });

  async function pipelineDownload(exportExpiresAt: string, advanceClock: () => void) {
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const userId = 'fixture-export-owner';
    const internal = 'fixture-internal-key';
    const nextAuth = 'fixture-nextauth-secret-that-is-long-enough';
    const env = exportEnv({
      INTERNAL_API_SECRET: internal,
      NEXTAUTH_SECRET: nextAuth,
      R2_ACCESS_KEY_ID: 'fixture-serving-id',
      R2_SECRET_ACCESS_KEY: {
        get: async () => {
          advanceClock();
          return 'fixture-serving-key';
        },
      },
    });
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: nextAuth,
      expiresInSeconds: 300,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    readyObject.mockResolvedValueOnce({
      r2_object_key: 'fixture-object',
      expires_at: exportExpiresAt,
    });
    const request = new Request('https://worker.test/internal/exports/download', {
      method: 'POST',
      headers: { 'x-internal-api-key': internal, authorization: `Bearer ${token}` },
      body: JSON.stringify({ version: 1, exportId }),
    });
    return { request, env, exportId };
  }

  it('dates the signature after the key read so the URL never outlives its deadline', async () => {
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

  it('refuses when the key read leaves less than a second before the export deadline', async () => {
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

  it('refuses when the export expires while the signing key is read', async () => {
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

  it.each([undefined, 'true'])('keeps legacy signing with comparison flag %s', async flag => {
    const exportId = 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c';
    const userId = 'fixture-export-owner';
    const internal = 'fixture-internal-key';
    const nextAuth = 'fixture-nextauth-secret-that-is-long-enough';
    const getBundle = vi.fn<BundleBinding['getBundle']>().mockResolvedValue({
      status: 'ok',
      workload: 'user-data-export',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: {
        INTERNAL_API_SECRET: { value: internal, version: 1 },
        NEXTAUTH_SECRET: { value: nextAuth, version: 1 },
        R2_ACCESS_KEY_ID: { value: 'fixture-other-id', version: 1 },
        R2_SECRET_ACCESS_KEY: { value: 'fixture-other-key', version: 1 },
      },
      missing: [],
    });
    const mintTokens = vi.fn(unexpectedBindingCall);
    const env = exportEnv({
      INTERNAL_API_SECRET: internal,
      NEXTAUTH_SECRET: nextAuth,
      R2_ACCESS_KEY_ID: 'fixture-serving-id',
      R2_SECRET_ACCESS_KEY: 'fixture-serving-key',
      STS: { getBundle, mintTokens },
      SECRETS_COMPARE_ENABLED: flag,
    });
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: nextAuth,
      expiresInSeconds: 300,
      audience: USER_DATA_EXPORT_AUDIENCE,
    });
    const request = new Request('https://worker.test/internal/exports/download', {
      method: 'POST',
      headers: { 'x-internal-api-key': internal, authorization: `Bearer ${token}` },
      body: JSON.stringify({ version: 1, exportId }),
    });
    readyObject.mockResolvedValueOnce({
      r2_object_key: 'fixture-object',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    const ctx = invocationContext();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('no outbound fetch expected'));
    try {
      const response = await worker.fetch(request, env, ctx);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(readyObject).toHaveBeenLastCalledWith(exportId, userId);
      const { downloadUrl } = (await response.json()) as { downloadUrl: string };
      const signedUrl = new URL(downloadUrl);
      expect(signedUrl.pathname).toBe('/fixture-export/fixture-object');
      expect(signedUrl.searchParams.get('X-Amz-Credential')).toMatch(/^fixture-serving-id\//);
      expect(fetch).not.toHaveBeenCalled();
      expect(mintTokens).not.toHaveBeenCalled();
      if (flag === 'true') {
        await Promise.all(ctx.waitUntil.mock.calls.map(([work]) => work));
        expect(getBundle).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith('user_data_export_secrets_compare', {
          route: 'download_signing',
          secret: 'R2_ACCESS_KEY_ID+R2_SECRET_ACCESS_KEY',
          source: 'secrets-store',
          result: 'mismatch',
        });
      } else {
        expect(ctx.waitUntil).not.toHaveBeenCalled();
        expect(getBundle).not.toHaveBeenCalled();
      }
    } finally {
      fetch.mockRestore();
      log.mockRestore();
    }
  });
});
