import { SELF, createExecutionContext, runInDurableObject } from 'cloudflare:test';
import type * as StsContractsModule from '@kilocode/sts-contracts';
import {
  JWKS_PATH,
  SECRET_CRUD_PATHS,
  STS_BUNDLE_HTTP_PATH,
  STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH,
  STS_CLOUDFLARE_DEPLOY_TOKEN_REVOKE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_HTTP_PATH,
  STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
  STS_FETCHED_AT_HEADER,
  STS_GITHUB_APP_TOKEN_HTTP_PATH,
  STS_STALE_HEADER,
  STS_TOKEN_HTTP_PATH,
  TOKEN_CLOCK_SKEW_SECONDS,
} from '@kilocode/sts-contracts';
import {
  computeJwkThumbprint,
  DPOP_REPLAY_LIFETIME_SECONDS,
  JWKS_FETCH_TIMEOUT_MS,
  type DpopPublicJwk,
} from '@kilocode/verify';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { serveBundle, serveWorkerCall } from '../../src/broker';
import {
  TOKEN_KEY_SET_DEADLINE_MS,
  TOKEN_SIGNER_RETRY_AFTER_SECONDS,
  WEBHOOK_KEY_RELOAD_MS,
  WEBHOOK_REFRESHER_DEADLINE_MS,
} from '../../src/constants';
import type * as DosCommonModule from '../../src/dos/common';
import { consumeGithubOidcJti, consumeOidcJti } from '../../src/dos/common';
import type { TokenSignerDO, TokenSignRequest, TokenSignResult } from '../../src/dos/TokenSignerDO';
import { getBundleStub, getDenialStub, getRefresherStub, getSignerStub } from '../../src/dos/stubs';
import {
  MANAGER_WEBHOOK_PATH,
  bundleResponse,
  clearDpopReplayCache,
  clearWebhookGateCache,
  createPartitionedDpopReplayCache,
  dbMigrationLeaseResponse,
  deployTokenResponse,
  handleRequest,
  mintResponse,
  readCappedText,
} from '../../src/http';
import { MANAGER_JWKS_PATH, readConfig } from '../../src/env';
import { JWKS_SNAPSHOT_PATH } from '../../src/jwks-snapshot';
import { IdentityVerifier } from '../../src/identity/verify';
import { loadPolicies } from '../../src/policy/load';
import { resetMintRateBuckets, type MintAuthority } from '../../src/tokens/mint';
import { servedPolicies } from '../fixtures/served-policies';
import { installManager, stubOfflineNetwork } from './manager';
import { resetBundleObject, resetDenialObject } from './reset';
import { config, env } from './test-env';
import { signWebhook, webhookBody } from './webhook';

beforeEach(async () => {
  clearDenialBuffers();
  clearDpopReplayCache();
  clearWebhookGateCache();
  resetMintRateBuckets();
  stubOfflineNetwork();
  await resetBundleObject(getBundleStub(env, config, 'o11y'));
  await resetDenialObject(getDenialStub(env, config));
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

const ETAG = `"${'e'.repeat(43)}"`;

describe('token key set deadline', () => {
  it('answers before a verifier gives up on its key-set fetch', () => {
    // A verifier that stopped waiting first would turn a slow but successful STS answer into a
    // failed fetch and a 503 for every token it checks meanwhile.
    expect(JWKS_FETCH_TIMEOUT_MS).toBeGreaterThan(TOKEN_KEY_SET_DEADLINE_MS);
  });
});

describe('manager login key set', () => {
  it('bounds a stuck manager signer request and does not cache the failure', async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<never>();
      const read = vi.fn(() => stalled.promise);
      const namespace = new Proxy(env.STS_SIGNER_DO, {
        get(target, property): unknown {
          if (property === 'getByName') return () => ({ getJwks: read });
          return Reflect.get(target, property);
        },
      });
      const request = new Request(`${config.issuer}/manager-auth/.well-known/jwks.json`);
      const result = handleRequest(
        request,
        { ...env, STS_SIGNER_DO: namespace },
        createExecutionContext()
      );
      await vi.advanceTimersByTimeAsync(TOKEN_KEY_SET_DEADLINE_MS);
      expect((await result).status).toBe(503);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 503 to followers waiting on a failed owner instead of issuing another signer call', async () => {
    vi.useFakeTimers();
    try {
      const ownerStarted = Promise.withResolvers<void>();
      const releaseOwner = Promise.withResolvers<void>();
      let calls = 0;
      const getJwks = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          ownerStarted.resolve();
          await releaseOwner.promise;
          throw new TypeError('signer down');
        }
        return { keys: [] };
      });
      const namespace = new Proxy(env.STS_SIGNER_DO, {
        get(target, property): unknown {
          if (property === 'getByName') return () => ({ getJwks });
          return Reflect.get(target, property);
        },
      });
      // A separate environment keeps this cold miss out of the development isolate cache; the
      // capability key keeps that environment usable without turning the key check malformed.
      const overrides = {
        STS_ENVIRONMENT: 'production' as const,
        STS_DO_CAPABILITY_KEY: 'test-failed-owner-capability-key-0123456789',
        STS_SIGNER_DO: namespace,
      };
      const pending = Array.from({ length: 4 }, () =>
        handleRequest(
          new Request(`${config.issuer}/manager-auth/.well-known/jwks.json`),
          { ...env, ...overrides },
          createExecutionContext()
        )
      );
      await ownerStarted.promise;
      // Let the followers reach the miss path and begin polling before the owner fails.
      await vi.advanceTimersByTimeAsync(20);
      releaseOwner.resolve();
      await vi.advanceTimersByTimeAsync(500);
      const responses = await Promise.all(pending);
      expect(responses.map(response => response.status)).toEqual([503, 503, 503, 503]);
      expect(getJwks).toHaveBeenCalledOnce();
      // The failed owner cleared the marker; the next request after the burst recovers.
      const recovered = await handleRequest(
        new Request(`${config.issuer}/manager-auth/.well-known/jwks.json`),
        { ...env, ...overrides },
        createExecutionContext()
      );
      expect(recovered.status).toBe(200);
      expect(getJwks).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent cold key-set misses into one signer call', async () => {
    vi.useFakeTimers();
    try {
      // The one owner call still answers from the real signer, so the isolate cache it
      // fills holds the real key set for the tests after this one.
      const gate = Promise.withResolvers<void>();
      const real = getSignerStub(env, config);
      const read = vi.fn(async () => {
        await gate.promise;
        return await real.getJwks();
      });
      const namespace = new Proxy(env.STS_SIGNER_DO, {
        get(target, property): unknown {
          if (property === 'getByName') return () => ({ getJwks: read });
          return Reflect.get(target, property);
        },
      });
      const pending = Promise.all(
        Array.from({ length: 10 }, () =>
          handleRequest(
            new Request(`${config.issuer}/manager-auth/.well-known/jwks.json`),
            { ...env, STS_SIGNER_DO: namespace },
            createExecutionContext()
          )
        )
      );
      gate.resolve();
      await vi.advanceTimersByTimeAsync(500);
      const responses = await pending;
      expect(responses.map(response => response.status)).toEqual(Array(10).fill(200));
      expect(read).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves one public ES256 key and no private material', async () => {
    const response = await SELF.fetch(`${config.issuer}/manager-auth/.well-known/jwks.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    const jwks = await response.json<{ keys: Array<Record<string, unknown>> }>();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    expect(jwks.keys[0].d).toBeUndefined();
  });

  it('no longer serves an OIDC discovery document', async () => {
    const response = await SELF.fetch(
      `${config.issuer}/manager-auth/.well-known/openid-configuration`
    );
    expect(response.status).toBe(404);
  });
});

describe('route method semantics', () => {
  it.each([MANAGER_JWKS_PATH, JWKS_PATH])(
    'serves HEAD for %s with GET status and headers and no body',
    async path => {
      const get = await SELF.fetch(`${config.issuer}${path}`);
      const head = await SELF.fetch(`${config.issuer}${path}`, { method: 'HEAD' });
      expect(get.status).toBe(200);
      expect(head.status).toBe(get.status);
      expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'));
      expect(head.headers.get('cache-control')).toBe(get.headers.get('cache-control'));
      expect(await head.text()).toBe('');
    }
  );

  it.each([MANAGER_JWKS_PATH, JWKS_PATH, JWKS_SNAPSHOT_PATH])(
    'answers 405 with Allow: GET, HEAD for unsupported methods on %s',
    async path => {
      const response = await SELF.fetch(`${config.issuer}${path}`, { method: 'POST' });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
    }
  );

  it.each([
    STS_TOKEN_HTTP_PATH,
    STS_BUNDLE_HTTP_PATH,
    STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH,
    STS_CLOUDFLARE_DEPLOY_TOKEN_REVOKE_HTTP_PATH,
    STS_GITHUB_APP_TOKEN_HTTP_PATH,
    STS_DB_MIGRATION_LEASE_HTTP_PATH,
    STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH,
    SECRET_CRUD_PATHS[0],
    MANAGER_WEBHOOK_PATH,
  ])('answers 405 with Allow: POST for unsupported methods on %s', async path => {
    const response = await SELF.fetch(`${config.issuer}${path}`, { method: 'GET' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });
});

describe('bundle HTTP route', () => {
  it('refuses a request without a bearer token', async () => {
    const response = await SELF.fetch(`${config.issuer}/v1/bundle`, { method: 'POST' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it.each(['bearer', 'BEARER'])('accepts the %s scheme case-insensitively', async scheme => {
    const token = unsignedToken({
      iss: 'https://oidc.fly.io/acme',
      aud: config.issuer,
    });
    const verify = vi.spyOn(IdentityVerifier.prototype, 'verify');
    const response = await handleRequest(
      new Request(`${config.issuer}/v1/bundle`, {
        method: 'POST',
        headers: { authorization: `${scheme} ${token}` },
      }),
      env,
      createExecutionContext()
    );
    expect(verify).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledWith(token);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('answers each 401 OIDC result with a Bearer challenge', () => {
    for (const response of [
      bundleResponse({ status: 'denied', reason: 'identity_rejected' }),
      mintResponse({ status: 'identity_rejected' }),
      deployTokenResponse({ status: 'denied', reason: 'identity_rejected' }),
      dbMigrationLeaseResponse({ status: 'denied', reason: 'identity_rejected' }),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
    }
  });

  it('refuses a token whose issuer no policy names', async () => {
    const response = await SELF.fetch(`${config.issuer}/v1/bundle`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${unsignedToken({ iss: 'https://oidc.fly.io/acme', aud: config.issuer })}`,
      },
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('refuses a request whose attestation expires while the body is read', async () => {
    const start = Date.UTC(2026, 0, 1);
    const exp = Math.floor(start / 1000);
    vi.spyOn(IdentityVerifier.prototype, 'verify').mockResolvedValue({
      status: 'verified',
      workload: 'web',
      provider: 'vercel',
      attestationExp: exp,
      attestationIat: exp,
      run: null,
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const body = new ReadableStream<Uint8Array>(
      {
        // `pull`, so the clock moves only once `handleRequest` starts reading the body.
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('{}'));
          // The upload itself outlived the attestation: exactly `exp` plus the verifier's
          // tolerance, the first instant `jose` refuses the claim.
          now.mockReturnValue(start + 60_000);
          controller.close();
        },
      },
      // A pull runs only when the reader asks for bytes, never on construction.
      { highWaterMark: 0 }
    );

    const response = await handleRequest(
      new Request(`${config.issuer}/v1/bundle`, {
        method: 'POST',
        headers: { authorization: 'Bearer verified-by-the-spy' },
        body,
      }),
      env,
      createExecutionContext()
    );

    // The same refusal a verification one minute later would give, before any bundle work.
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('recognizes a Vercel team slug issuer that no policy names and refuses the team id form', async () => {
    // `kilocode` is named by the web policy, so the slug here is one no policy names.
    for (const [team, status, reason] of [
      ['acme', 401, 'identity_rejected'],
      ['team_ItxRShuUkJaEd9GmXMEEgunb', 401, 'identity_rejected'],
    ] as const) {
      const response = await SELF.fetch(`${config.issuer}/v1/bundle`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${unsignedToken({ iss: `https://oidc.vercel.com/${team}`, aud: config.issuer })}`,
        },
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ status: 'denied', reason });
    }
  });

  it('sends the stale flag and fetchedAt as headers on a 304', async () => {
    const fetchedAt = new Date().toISOString();
    const response = bundleResponse({ status: 'not_modified', etag: ETAG, stale: true, fetchedAt });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe(ETAG);
    expect(response.headers.get(STS_STALE_HEADER)).toBe('true');
    expect(response.headers.get(STS_FETCHED_AT_HEADER)).toBe(fetchedAt);
    expect(await response.text()).toBe('');

    const fresh = bundleResponse({ status: 'not_modified', etag: ETAG, stale: false, fetchedAt });
    expect(fresh.headers.get(STS_STALE_HEADER)).toBe('false');
  });

  it('maps a verifier outage to 503 with Retry-After', async () => {
    const response = bundleResponse({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: 30,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
  });

  it('returns 404 outside the routes', async () => {
    const response = await SELF.fetch(`${config.issuer}/not-a-route`);
    expect(response.status).toBe(404);
  });
});

describe('manager webhook route', () => {
  const WEBHOOK_SECRET = 'synthetic-webhook-secret';

  function refresherNamespace(options: {
    webhookSecret: () => Promise<string>;
    requestWebhookRefresh?: () => Promise<void>;
  }): typeof env.STS_REFRESHER_DO {
    return new Proxy(env.STS_REFRESHER_DO, {
      get(target, property): unknown {
        if (property === 'getByName') {
          return () => ({
            webhookSecret: options.webhookSecret,
            requestWebhookRefresh: options.requestWebhookRefresh ?? (async () => {}),
          });
        }
        return Reflect.get(target, property);
      },
    });
  }

  async function webhookRequest(secret: string): Promise<Request> {
    const body = webhookBody({ timestamp: Date.now() });
    return new Request(`${config.issuer}${MANAGER_WEBHOOK_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-infisical-signature': await signWebhook(secret, body),
      },
      body,
    });
  }

  const realSetTimeout = globalThis.setTimeout;

  async function waitFor(predicate: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await new Promise<void>(resolve => realSetTimeout(resolve, 0));
    }
    throw new Error('webhook fault injection condition was not reached');
  }

  async function settledResponse(response: Promise<Response>): Promise<Response | null> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const settled = await Promise.race([response, Promise.resolve(null)]);
      if (settled !== null) return settled;
      await Promise.resolve();
    }
    return null;
  }

  it('answers a retryable 503 when a cold webhook secret load stalls', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stalled = Promise.withResolvers<string>();
      let loadCalled = false;
      const webhookSecret = vi.fn(() => {
        loadCalled = true;
        return stalled.promise;
      });
      const webhookEnv = {
        ...env,
        STS_REFRESHER_DO: refresherNamespace({ webhookSecret }),
      };
      const pending = handleRequest(
        await webhookRequest(WEBHOOK_SECRET),
        webhookEnv,
        createExecutionContext()
      );
      await waitFor(() => loadCalled);
      await vi.advanceTimersByTimeAsync(WEBHOOK_REFRESHER_DEADLINE_MS);
      const response = await settledResponse(pending);
      expect(response?.status).toBe(503);
      expect(response?.headers.get('cache-control')).toBe('no-store');
      expect(response?.headers.get('retry-after')).toBe('30');
      expect(await response?.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(warn).toHaveBeenCalledWith('sts: manager webhook secret could not be loaded', {
        outcome: 'deadline',
        reason: 'none',
      });
      expect(webhookSecret).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a retryable 503 when a warm-isolate webhook reload stalls and recovers', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let currentSecret = 'first-secret';
      let stalled: { promise: Promise<string> } | null = null;
      const webhookSecret = vi.fn(() =>
        stalled === null ? Promise.resolve(currentSecret) : stalled.promise
      );
      const webhookEnv = {
        ...env,
        STS_REFRESHER_DO: refresherNamespace({ webhookSecret }),
      };

      const warm = await handleRequest(
        await webhookRequest('first-secret'),
        webhookEnv,
        createExecutionContext()
      );
      expect(warm.status).toBe(200);

      await vi.advanceTimersByTimeAsync(WEBHOOK_KEY_RELOAD_MS);
      stalled = Promise.withResolvers<string>();
      const callsBeforeStall = webhookSecret.mock.calls.length;
      const pending = handleRequest(
        await webhookRequest('rotated-secret'),
        webhookEnv,
        createExecutionContext()
      );
      await waitFor(() => webhookSecret.mock.calls.length > callsBeforeStall);
      await vi.advanceTimersByTimeAsync(WEBHOOK_REFRESHER_DEADLINE_MS);
      const stalledResponse = await settledResponse(pending);
      expect(stalledResponse?.status).toBe(503);
      expect(stalledResponse?.headers.get('retry-after')).toBe('30');

      // During the reload cooldown a rotated secret still cannot be proven: 503, not 401.
      const cooling = await handleRequest(
        await webhookRequest('rotated-secret'),
        webhookEnv,
        createExecutionContext()
      );
      expect(cooling.status).toBe(503);

      stalled = null;
      currentSecret = 'rotated-secret';
      await vi.advanceTimersByTimeAsync(WEBHOOK_KEY_RELOAD_MS);
      const recovered = await handleRequest(
        await webhookRequest('rotated-secret'),
        webhookEnv,
        createExecutionContext()
      );
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ status: 'refresh' });
      expect(webhookSecret).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 503 to a stalled refresh request and keeps the warm webhook key', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stalled = Promise.withResolvers<void>();
      let stall = true;
      const webhookSecret = vi.fn(async () => WEBHOOK_SECRET);
      const requestWebhookRefresh = vi.fn(() => (stall ? stalled.promise : Promise.resolve()));
      const webhookEnv = {
        ...env,
        STS_REFRESHER_DO: refresherNamespace({ webhookSecret, requestWebhookRefresh }),
      };

      const pending = handleRequest(
        await webhookRequest(WEBHOOK_SECRET),
        webhookEnv,
        createExecutionContext()
      );
      await waitFor(() => requestWebhookRefresh.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(WEBHOOK_REFRESHER_DEADLINE_MS);
      const response = await settledResponse(pending);
      expect(response?.status).toBe(503);
      expect(response?.headers.get('cache-control')).toBe('no-store');
      expect(warn).toHaveBeenCalledWith('sts: manager webhook refresh request failed', {
        outcome: 'deadline',
        reason: 'none',
      });

      stall = false;
      const next = await handleRequest(
        await webhookRequest(WEBHOOK_SECRET),
        webhookEnv,
        createExecutionContext()
      );
      expect(next.status).toBe(200);
      expect(await next.json()).toEqual({ status: 'refresh' });
      expect(webhookSecret).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 503 and logs immediate refresher RPC failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failedSecretEnv = {
      ...env,
      STS_REFRESHER_DO: refresherNamespace({
        webhookSecret: async () => {
          throw new Error('refresher unavailable');
        },
      }),
    };
    const failedSecret = await handleRequest(
      await webhookRequest(WEBHOOK_SECRET),
      failedSecretEnv,
      createExecutionContext()
    );
    expect(failedSecret.status).toBe(503);
    expect(warn).toHaveBeenLastCalledWith('sts: manager webhook secret could not be loaded', {
      outcome: 'failed',
      reason: 'Error',
    });

    clearWebhookGateCache();
    const failedRefreshEnv = {
      ...env,
      STS_REFRESHER_DO: refresherNamespace({
        webhookSecret: async () => WEBHOOK_SECRET,
        requestWebhookRefresh: async () => {
          throw new Error('refresher unavailable');
        },
      }),
    };
    const failedRefresh = await handleRequest(
      await webhookRequest(WEBHOOK_SECRET),
      failedRefreshEnv,
      createExecutionContext()
    );
    expect(failedRefresh.status).toBe(503);
    expect(warn).toHaveBeenLastCalledWith('sts: manager webhook refresh request failed', {
      outcome: 'failed',
      reason: 'Error',
    });
  });

  it('passes a signed webhook to the refresher and refuses an unsigned one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installManager({ secrets: [] });
    const refresher = getRefresherStub(env, config);
    const key = await refresher.webhookSecret();

    const body = webhookBody({ timestamp: Date.now() });
    const signed = await SELF.fetch(`${config.issuer}/manager-webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-infisical-signature': await signWebhook(key, body),
      },
      body,
    });
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ status: 'refresh' });

    const unsigned = await SELF.fetch(`${config.issuer}/manager-webhook`, {
      method: 'POST',
      body,
    });
    expect(unsigned.status).toBe(401);

    const forged = await SELF.fetch(`${config.issuer}/manager-webhook`, {
      method: 'POST',
      headers: { 'x-infisical-signature': await signWebhook('guessed', body) },
      body,
    });
    expect(forged.status).toBe(401);
  });
});

function chunkedBody(chunks: number, chunkBytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === chunks) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(chunkBytes).fill(0x61));
    },
  });
}

describe('request body limits', () => {
  it('stops reading a chunked body past the limit', async () => {
    const request = new Request('https://sts.test/manager-webhook', {
      method: 'POST',
      body: chunkedBody(1_000, 16 * 1024),
    });
    expect(request.headers.get('content-length')).toBeNull();
    expect(await readCappedText(request, 64 * 1024)).toEqual({ status: 'too_large' });

    const small = new Request('https://sts.test/manager-webhook', {
      method: 'POST',
      body: chunkedBody(2, 1024),
    });
    expect(await readCappedText(small, 64 * 1024)).toEqual({
      status: 'ok',
      text: 'a'.repeat(2048),
    });
  });

  it('cancels a body that does not finish arriving before the deadline', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues and never closes: the upload stalls with the request open.
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request('https://sts.test/manager-webhook', { method: 'POST', body });
    expect(await readCappedText(request, 64 * 1024, 20)).toEqual({ status: 'timed_out' });
    expect(cancelled).toBe(true);
  });

  it('answers 413 to an oversized chunked webhook without a Content-Length', async () => {
    const signature = `t=${Date.now()};${'0'.repeat(64)}`;
    const response = await SELF.fetch(`${config.issuer}/manager-webhook`, {
      method: 'POST',
      headers: { 'x-infisical-signature': signature },
      body: chunkedBody(64, 16 * 1024),
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'too_large' });
  });
});

describe('worker-binding entry', () => {
  it('serves the caller named in props after its policy check', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundleV2({
      workload: 'o11y',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 7, id: 'id-ae' } },
      missing: [],
      fetchedAt: new Date().toISOString(),
      policyHash: await servedPolicies.workloadHash('development', 'o11y'),
      stale: false,
      generation: 1,
    });

    const pending: Promise<unknown>[] = [];
    const result = await serveWorkerCall(
      env,
      config,
      'o11y',
      {},
      promise => pending.push(promise),
      'worker_rpc',
      servedPolicies
    );
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.workload).toBe('o11y');
    expect(result.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'ae-token', version: 7 });
    expect(pending).toHaveLength(0);
  });

  it('denies a caller with no policy and records the denial for the audit stream', async () => {
    const pending: Promise<unknown>[] = [];
    expect(
      await serveWorkerCall(
        env,
        config,
        'unknown-worker',
        {},
        promise => pending.push(promise),
        'worker_rpc'
      )
    ).toEqual({ status: 'denied', reason: 'unknown_workload' });
    await Promise.all(pending);
    expect(await pendingDenials()).toEqual([
      { key: 'overflow:worker-binding:unknown_workload:unknown-worker', count: 1 },
    ]);

    // Repeats in the same minute are counted in the isolate and cost no denial-object hop.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await serveWorkerCall(
        env,
        config,
        'unknown-worker',
        {},
        promise => pending.push(promise),
        'worker_rpc'
      );
    }
    expect(pending).toHaveLength(1);
  });

  it('answers unavailable with a retry when the bundle object call fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // An invalid workload name makes the bundle object's own input check throw.
    expect(await serveBundle(env, config, 'Not A Workload', {}, { channel: 'http' })).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: 30,
    });
    expect(errors).toHaveBeenCalledWith(
      'sts: bundle object call failed',
      expect.objectContaining({
        workload: 'Not A Workload',
        channel: 'http',
        reason: expect.any(String),
        detail: expect.any(String),
        elapsedMs: expect.any(Number),
      })
    );
  });
});

describe('HTTP denials', () => {
  it('logs an unverified token and records no denial', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = unsignedToken({ iss: 'https://issuer.example', aud: config.issuer });
    const response = await SELF.fetch(`${config.issuer}/v1/bundle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(401);
    expect(await pendingDenials()).toEqual([]);
    const logged = JSON.stringify(warnings.mock.calls);
    expect(logged).toContain('token not verified');
    expect(logged).not.toContain(token);
  });

  it.each([
    ['tab separator', 'Bearer\tabc.def.ghi'],
    ['empty token', 'Bearer '],
    ['embedded whitespace', 'Bearer abc def'],
    ['non-b64token character', 'Bearer abc!def'],
    ['padding-only token', 'Bearer ='],
  ])('rejects malformed RFC 6750 Bearer header (%s) as missing', async (_label, header) => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await SELF.fetch(`${config.issuer}/v1/ci/github-app-token`, {
      method: 'POST',
      headers: { authorization: header },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(warnings).toHaveBeenCalledWith(
      'sts: github app token request refused: no bearer token',
      { stage: 'authorization', outcome: 'missing', issuer: config.issuer }
    );
  });

  it('logs an empty bearer on a CI route with its stage, outcome and issuer', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await SELF.fetch(`${config.issuer}/v1/ci/github-app-token`, {
      method: 'POST',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(warnings).toHaveBeenCalledWith(
      'sts: github app token request refused: no bearer token',
      { stage: 'authorization', outcome: 'missing', issuer: config.issuer }
    );
  });

  it('logs a provider lookup failure on a CI route before answering 503', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = unsignedToken({
      iss: 'https://token.actions.githubusercontent.com',
      aud: config.issuer,
    });
    const response = await SELF.fetch(`${config.issuer}/v1/ci/github-app-token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(503);
    expect(warnings).toHaveBeenCalledWith(
      'sts: github app token request refused: provider lookup failed',
      {
        stage: 'discovery',
        outcome: 'unavailable',
        issuer: config.issuer,
        elapsedMs: expect.any(Number),
        retryAfterSeconds: 30,
      }
    );
    const logged = JSON.stringify(warnings.mock.calls);
    expect(logged).not.toContain(token);
  });
});

describe('issuer configuration', () => {
  it('caches an unchanged env', () => {
    const primary = readConfig(env);
    expect(readConfig(env)).toBe(primary);
  });
});

describe('OIDC jti single-use replay guard', () => {
  it('accepts a fresh jti once, rejects replay, prunes oldest-expiring first, and enforces DO-side exp + margin', async () => {
    const results = await runInDurableObject(getDenialStub(env, config), (_instance, state) => {
      try {
        const t0 = 1_700_000_000_000;
        const first = consumeOidcJti(state.storage, 'jti-1', t0 + 60_000, t0);
        const replay = consumeOidcJti(state.storage, 'jti-1', t0 + 60_000, t0 + 1_000);
        const afterExpiry = consumeOidcJti(state.storage, 'jti-1', t0 + 120_000, t0 + 61_000);
        // Insert 70 live entries with lexically earlier keys (`a-*`), plus one lexically later
        // expired entry (`z-expired`), and confirm expiry-ordered pruning still removes `z-expired`.
        for (let i = 0; i < 70; i += 1) {
          consumeOidcJti(state.storage, `a-live-${String(i).padStart(2, '0')}`, t0 + 500_000, t0);
        }
        consumeOidcJti(state.storage, 'z-expired', t0 + 1_000, t0);
        consumeOidcJti(state.storage, 'jti-trigger', t0 + 500_000, t0 + 61_000);
        const lexicallyLateExpiredPruned = state.storage.kv.get('oidc-jti:z-expired') === undefined;

        // DO-side expiry boundary: accepted until exp + TOKEN_CLOCK_SKEW_SECONDS, tombstoned past
        // that for the extra RPC margin.
        const expSec = Math.floor(t0 / 1000) + 300;
        const freshGh = consumeGithubOidcJti(state.storage, 'gh-1', expSec, t0);
        const lateReplayPastAcceptance = consumeGithubOidcJti(
          state.storage,
          'gh-1',
          expSec,
          (expSec + TOKEN_CLOCK_SKEW_SECONDS) * 1000
        );
        const freshTokenPastAcceptance = consumeGithubOidcJti(
          state.storage,
          'gh-fresh-too-late',
          expSec,
          (expSec + TOKEN_CLOCK_SKEW_SECONDS) * 1000
        );
        const tombstoneStillLiveAtExpPlus90 =
          (state.storage.kv.get<number>('oidc-jti:gh-1') ?? 0) >
          (expSec + TOKEN_CLOCK_SKEW_SECONDS + 30) * 1000;
        return {
          first,
          replay,
          afterExpiry,
          lexicallyLateExpiredPruned,
          freshGh,
          lateReplayPastAcceptance,
          freshTokenPastAcceptance,
          tombstoneStillLiveAtExpPlus90,
        };
      } finally {
        for (const [k] of state.storage.kv.list({ prefix: 'oidc-jti' })) {
          state.storage.kv.delete(k);
        }
      }
    });
    expect(results).toEqual({
      first: true,
      replay: false,
      afterExpiry: true,
      lexicallyLateExpiredPruned: true,
      freshGh: true,
      lateReplayPastAcceptance: false,
      freshTokenPastAcceptance: false,
      tombstoneStillLiveAtExpPlus90: true,
    });
  });

  it('accepts and tombstones a fresh jti through the 60-second grace window, including fractional exp', async () => {
    const results = await runInDurableObject(getDenialStub(env, config), (_instance, state) => {
      try {
        const expSeconds = 1_700_000_000.25;
        const expMs = expSeconds * 1000;
        const graceCutoffMs = (expSeconds + TOKEN_CLOCK_SKEW_SECONDS) * 1000;

        const acceptedAtExp = consumeGithubOidcJti(state.storage, 'gh-at-exp', expSeconds, expMs);
        const replayedAtExp = consumeGithubOidcJti(state.storage, 'gh-at-exp', expSeconds, expMs);
        const acceptedInsideGrace = consumeGithubOidcJti(
          state.storage,
          'gh-inside-grace',
          expSeconds,
          graceCutoffMs - 1
        );
        const replayedInsideGrace = consumeGithubOidcJti(
          state.storage,
          'gh-inside-grace',
          expSeconds,
          graceCutoffMs - 1
        );
        const rejectedAtCutoff = consumeGithubOidcJti(
          state.storage,
          'gh-at-cutoff',
          expSeconds,
          graceCutoffMs
        );

        return {
          acceptedAtExp,
          replayedAtExp,
          acceptedInsideGrace,
          replayedInsideGrace,
          rejectedAtCutoff,
          atExpTombstone: state.storage.kv.get<number>('oidc-jti:gh-at-exp'),
          insideGraceTombstone: state.storage.kv.get<number>('oidc-jti:gh-inside-grace'),
          cutoffTombstone: state.storage.kv.get<unknown>('oidc-jti:gh-at-cutoff'),
        };
      } finally {
        for (const [k] of state.storage.kv.list({ prefix: 'oidc-jti' })) {
          state.storage.kv.delete(k);
        }
      }
    });

    expect(results).toEqual({
      acceptedAtExp: true,
      replayedAtExp: false,
      acceptedInsideGrace: true,
      replayedInsideGrace: false,
      rejectedAtCutoff: false,
      atExpTombstone: (1_700_000_000.25 + TOKEN_CLOCK_SKEW_SECONDS + 60) * 1000,
      insideGraceTombstone: (1_700_000_000.25 + TOKEN_CLOCK_SKEW_SECONDS + 60) * 1000,
      cutoffTombstone: undefined,
    });
  });

  it('falls back to a 600-second base expiry plus clock-skew and tombstone margins when exp is omitted', async () => {
    const results = await runInDurableObject(getDenialStub(env, config), (_instance, state) => {
      try {
        const nowMs = 1_700_000_000_000;
        const baseExpiresAtMs = (Math.floor(nowMs / 1000) + 600) * 1000;
        const tombstoneExpiresAtMs =
          (Math.floor(nowMs / 1000) + 600 + TOKEN_CLOCK_SKEW_SECONDS + 60) * 1000;

        const fresh = consumeGithubOidcJti(state.storage, 'gh-no-exp', undefined, nowMs);
        const initialTombstone = state.storage.kv.get<number>('oidc-jti:gh-no-exp');
        const replayAtBaseExpiry = consumeGithubOidcJti(
          state.storage,
          'gh-no-exp',
          undefined,
          baseExpiresAtMs
        );
        const replayJustBeforeTombstone = consumeGithubOidcJti(
          state.storage,
          'gh-no-exp',
          undefined,
          tombstoneExpiresAtMs - 1
        );
        const reconsumedAtTombstone = consumeGithubOidcJti(
          state.storage,
          'gh-no-exp',
          undefined,
          tombstoneExpiresAtMs
        );
        const refreshedTombstone = state.storage.kv.get<number>('oidc-jti:gh-no-exp');

        return {
          fresh,
          initialTombstone,
          replayAtBaseExpiry,
          replayJustBeforeTombstone,
          reconsumedAtTombstone,
          refreshedTombstone,
        };
      } finally {
        for (const [k] of state.storage.kv.list({ prefix: 'oidc-jti' })) {
          state.storage.kv.delete(k);
        }
      }
    });

    expect(results).toEqual({
      fresh: true,
      initialTombstone: (1_700_000_000 + 720) * 1000,
      replayAtBaseExpiry: false,
      replayJustBeforeTombstone: false,
      reconsumedAtTombstone: true,
      refreshedTombstone: (1_700_000_000 + 1_440) * 1000,
    });
  });

  it('follows TOKEN_CLOCK_SKEW_SECONDS from @kilocode/sts-contracts for DO expiry and tombstones', async () => {
    const customSkew = 15;
    const actual = await vi.importActual<typeof StsContractsModule>('@kilocode/sts-contracts');
    vi.doMock('@kilocode/sts-contracts', () => ({
      ...actual,
      TOKEN_CLOCK_SKEW_SECONDS: customSkew,
    }));
    try {
      const moduleSpecifier = '../../src/dos/common?clock-skew-drift';
      const { consumeGithubOidcJti: mockedConsumeGithubOidcJti } = (await import(
        /* @vite-ignore */ moduleSpecifier
      )) as typeof DosCommonModule;
      const expSeconds = 1_700_000_000;
      const cutoffMs = (expSeconds + customSkew) * 1000;
      const results = await runInDurableObject(getDenialStub(env, config), (_instance, state) => {
        try {
          const acceptedInsideSkew = mockedConsumeGithubOidcJti(
            state.storage,
            'gh-custom-skew-inside',
            expSeconds,
            cutoffMs - 1
          );
          const rejectedAtCutoff = mockedConsumeGithubOidcJti(
            state.storage,
            'gh-custom-skew-cutoff',
            expSeconds,
            cutoffMs
          );
          return {
            acceptedInsideSkew,
            rejectedAtCutoff,
            tombstone: state.storage.kv.get<number>('oidc-jti:gh-custom-skew-inside'),
            cutoffTombstone: state.storage.kv.get<unknown>('oidc-jti:gh-custom-skew-cutoff'),
          };
        } finally {
          for (const [k] of state.storage.kv.list({ prefix: 'oidc-jti' })) {
            state.storage.kv.delete(k);
          }
        }
      });

      expect(results).toEqual({
        acceptedInsideSkew: true,
        rejectedAtCutoff: false,
        tombstone: (expSeconds + customSkew + 60) * 1000,
        cutoffTombstone: undefined,
      });
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
    }
  });
});

describe('DPoP replay cache on POST /v1/token', () => {
  const dpopEntry = { audience: 'aud-1', scope: 'aud-1:read' };
  const dpopScopes = { 'aud-1': { scopes: ['aud-1:read'] } } as const;
  const dpopPolicies = loadPolicies(
    {
      'dpop-workload.yaml': `
workload: dpop-workload
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: ['aud-1:read']
`,
      'dpop-other.yaml': `
workload: dpop-other
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: ['aud-1:read']
`,
    },
    { scopeRegistry: dpopScopes }
  );
  const dpopAuthority: MintAuthority = { scopes: dpopScopes, policies: dpopPolicies };

  let dpopPrivateKey!: CryptoKey;
  let dpopPublicJwk!: JWK;
  let dpopJkt!: string;

  beforeAll(async () => {
    const keys = await generateKeyPair('ES256', { extractable: true });
    dpopPrivateKey = keys.privateKey;
    dpopPublicJwk = await exportJWK(keys.publicKey);
    dpopJkt = await computeJwkThumbprint(dpopPublicJwk as unknown as DpopPublicJwk);
  });

  async function dpopProof(jti: string): Promise<string> {
    return await new SignJWT({
      jti,
      htm: 'POST',
      htu: `${config.issuer}${STS_TOKEN_HTTP_PATH}`,
      iat: Math.floor(Date.now() / 1000),
    })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: dpopPublicJwk })
      .sign(dpopPrivateKey);
  }

  function verifiedOutcome(workload: string, attestationExp?: number) {
    const exp = attestationExp ?? Math.floor(Date.now() / 1000) + 3600;
    return {
      status: 'verified' as const,
      workload,
      provider: 'fly' as const,
      attestationExp: exp,
      attestationIat: exp - 60,
      run: null,
    };
  }

  function stubVerifiedWorkload(workload = 'dpop-workload', attestationExp?: number) {
    return vi
      .spyOn(IdentityVerifier.prototype, 'verify')
      .mockResolvedValue(verifiedOutcome(workload, attestationExp));
  }

  function stubTokenSigner(): TokenSignRequest[] {
    const requests: TokenSignRequest[] = [];
    vi.spyOn(env.STS_TOKEN_SIGNER_DO, 'getByName').mockImplementation(name => {
      return {
        id: env.STS_TOKEN_SIGNER_DO.idFromName(name),
        mint: async (request: TokenSignRequest): Promise<TokenSignResult> => {
          requests.push(request);
          return {
            status: 'signed',
            tokens: request.request.tokens.map(({ audience, scope }) => ({
              status: 'issued',
              audience,
              scope,
              token: `issued.${scope}`,
              jti: `jti.${scope}`,
              expiresAt: 1_800_000_000,
            })),
          };
        },
      } as unknown as DurableObjectStub<TokenSignerDO>;
    });
    return requests;
  }

  async function postToken(
    body: unknown,
    proof: string | null,
    options?: { authority?: MintAuthority; pending?: Promise<unknown>[] }
  ): Promise<Response> {
    const pending = options?.pending ?? [];
    const headers: Record<string, string> = {
      authorization: 'Bearer verified-by-the-spy',
      'content-type': 'application/json',
    };
    if (proof !== null) headers['dpop'] = proof;
    const waitUntil = (promise: Promise<unknown>) => {
      pending.push(promise);
    };
    const ctx = { waitUntil, passThroughOnException: () => undefined, props: {} };
    const response = await handleRequest(
      new Request(`${config.issuer}${STS_TOKEN_HTTP_PATH}`, {
        method: 'POST',
        headers,
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      env,
      ctx as unknown as ExecutionContext,
      options?.authority ?? dpopAuthority
    );
    if (options?.pending === undefined) await Promise.all(pending);
    return response;
  }

  it('mints a DPoP-bound token for a valid request', async () => {
    stubVerifiedWorkload();
    const requests = stubTokenSigner();
    const proof = await dpopProof('dpop-jti-happy-000001');
    const response = await postToken({ tokens: [dpopEntry] }, proof);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      tokens: [{ status: 'issued', ...dpopEntry }],
    });
    expect(requests[0]?.request.dpopJkt).toBe(dpopJkt);
  });

  it.each([
    ['schema-invalid', JSON.stringify({ tokens: [] })],
    ['non-object JSON', '[]'],
    ['mismatched dpopJkt', JSON.stringify({ tokens: [dpopEntry], dpopJkt: 'A'.repeat(43) })],
  ])('does not consume the proof for a %s body', async (_label, body) => {
    stubVerifiedWorkload();
    stubTokenSigner();
    const proof = await dpopProof('dpop-jti-invalid-000001');
    const refused = await postToken(body, proof);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({ status: 'invalid_request' });

    const accepted = await postToken({ tokens: [dpopEntry] }, proof);
    expect(accepted.status).toBe(200);
  });

  it('validates the mint body before verifying the DPoP proof', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubVerifiedWorkload();
    stubTokenSigner();
    const response = await postToken(JSON.stringify({ tokens: [] }), 'not-a-dpop-proof');
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ status: 'invalid_request' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not consume the proof when policy denies every requested token', async () => {
    stubVerifiedWorkload();
    stubTokenSigner();
    const proof = await dpopProof('dpop-jti-denied-0000001');
    const denied = await postToken(
      { tokens: [{ audience: 'aud-1', scope: 'aud-1:write' }] },
      proof
    );
    expect(denied.status).toBe(200);
    await expect(denied.json()).resolves.toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', reason: 'unknown_scope' }],
    });

    const accepted = await postToken({ tokens: [dpopEntry] }, proof);
    expect(accepted.status).toBe(200);
  });

  it('does not consume the proof when the caller has no policy', async () => {
    const verify = stubVerifiedWorkload('dpop-unlisted');
    stubTokenSigner();
    const proof = await dpopProof('dpop-jti-unlisted-00001');
    const denied = await postToken({ tokens: [dpopEntry] }, proof);
    expect(denied.status).toBe(200);
    await expect(denied.json()).resolves.toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', reason: 'unknown_workload' }],
    });

    verify.mockResolvedValue(verifiedOutcome('dpop-workload'));
    const accepted = await postToken({ tokens: [dpopEntry] }, proof);
    expect(accepted.status).toBe(200);
  });

  it('does not consume the proof when the attestation is expiring', async () => {
    const verify = stubVerifiedWorkload('dpop-workload', Math.floor(Date.now() / 1000) + 30);
    stubTokenSigner();
    const proof = await dpopProof('dpop-jti-expiring-00001');
    const denied = await postToken({ tokens: [dpopEntry] }, proof);
    expect(denied.status).toBe(200);
    await expect(denied.json()).resolves.toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', reason: 'attestation_expiring' }],
    });

    verify.mockResolvedValue(verifiedOutcome('dpop-workload'));
    const accepted = await postToken({ tokens: [dpopEntry] }, proof);
    expect(accepted.status).toBe(200);
  });

  it('does not consume the proof for a rate-limited request', async () => {
    stubVerifiedWorkload();
    stubTokenSigner();
    const authority: MintAuthority = {
      ...dpopAuthority,
      mintRateLimit: { limit: 1, windowMs: 60_000 },
    };
    const first = await postToken(
      { tokens: [dpopEntry] },
      await dpopProof('dpop-jti-ratelimit-0001'),
      { authority }
    );
    expect(first.status).toBe(200);

    const secondProof = await dpopProof('dpop-jti-ratelimit-0002');
    const limited = await postToken({ tokens: [dpopEntry] }, secondProof, { authority });
    expect(limited.status).toBe(503);
    expect(limited.headers.get('retry-after')).toBe(String(TOKEN_SIGNER_RETRY_AFTER_SECONDS));
    await expect(limited.json()).resolves.toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });

    resetMintRateBuckets();
    const accepted = await postToken({ tokens: [dpopEntry] }, secondProof, { authority });
    expect(accepted.status).toBe(200);
  });

  it('rejects a replayed proof with a dpop_replayed warning and identity_rejected denial', async () => {
    const pending: Promise<unknown>[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubVerifiedWorkload();
    stubTokenSigner();
    const proof = await dpopProof('dpop-jti-replay-0000001');
    const accepted = await postToken({ tokens: [dpopEntry] }, proof, { pending });
    expect(accepted.status).toBe(200);

    const replay = await postToken({ tokens: [dpopEntry] }, proof, { pending });
    expect(replay.status).toBe(400);
    await expect(replay.json()).resolves.toEqual({ status: 'invalid_request' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'sts.token.dpop_refused',
      reason: 'dpop_replayed',
      workload: 'dpop-workload',
    });
    await Promise.all(pending);
    expect(await pendingDenials()).toEqual([
      {
        key: JSON.stringify([
          'token',
          'http',
          'identity_rejected',
          'dpop-workload',
          null,
          null,
          [['provider', 'fly']],
        ]),
        count: 1,
      },
    ]);
  });

  it('rejects a proof already consumed by another workload', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const verify = stubVerifiedWorkload('dpop-workload');
    stubTokenSigner();
    const proof = await dpopProof('dpop-jti-cross-00000001');
    const first = await postToken({ tokens: [dpopEntry] }, proof);
    expect(first.status).toBe(200);

    verify.mockResolvedValue(verifiedOutcome('dpop-other'));
    const replay = await postToken({ tokens: [dpopEntry] }, proof);
    expect(replay.status).toBe(400);
    await expect(replay.json()).resolves.toEqual({ status: 'invalid_request' });
  });

  it.each([
    { label: 'workload quota', capacity: [100, 1], scope: 'workload' },
    { label: 'isolate cap', capacity: [1, 100], scope: 'isolate' },
  ] as const)('answers 503 with Retry-After on $label refusal', async ({ capacity, scope }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clearDpopReplayCache(...capacity);
    stubVerifiedWorkload();
    const requests = stubTokenSigner();
    const accepted = await postToken(
      { tokens: [dpopEntry] },
      await dpopProof('dpop-jti-capacity-0001')
    );
    expect(accepted.status).toBe(200);

    const refused = await postToken(
      { tokens: [dpopEntry] },
      await dpopProof('dpop-jti-capacity-0002')
    );
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe(String(TOKEN_SIGNER_RETRY_AFTER_SECONDS));
    await expect(refused.json()).resolves.toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(requests).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'sts.token.dpop_refused',
      reason: 'replay_cache_full',
      scope,
      workload: 'dpop-workload',
    });
  });
});

describe('createPartitionedDpopReplayCache', () => {
  it('caps each workload while keeping replay detection global and others available', () => {
    const cache = createPartitionedDpopReplayCache(100, 2);
    expect(cache.consume('development:a', 'jti-1', 'jkt-1')).toBe('accepted');
    expect(cache.consume('development:a', 'jti-2', 'jkt-1')).toBe('accepted');
    expect(cache.consume('development:a', 'jti-3', 'jkt-1')).toBe('workload_capacity');
    expect(cache.consume('development:a', 'jti-1', 'jkt-1')).toBe('replayed');
    expect(cache.consume('development:b', 'jti-1', 'jkt-1')).toBe('replayed');
    expect(cache.consume('development:b', 'jti-3', 'jkt-2')).toBe('accepted');
  });

  it('checks replays before capacity and enforces the isolate cap', () => {
    const cache = createPartitionedDpopReplayCache(2, 10);
    expect(cache.consume('development:a', 'jti-1', 'jkt-1')).toBe('accepted');
    expect(cache.consume('development:b', 'jti-2', 'jkt-2')).toBe('accepted');
    expect(cache.consume('development:a', 'jti-1', 'jkt-1')).toBe('replayed');
    expect(cache.consume('development:a', 'jti-2', 'jkt-2')).toBe('replayed');
    expect(cache.consume('development:a', 'jti-3', 'jkt-1')).toBe('isolate_capacity');
  });

  it('releases expired entries from the owning workload quota', () => {
    const start = 1_700_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const cache = createPartitionedDpopReplayCache(10, 1);
      expect(cache.consume('development:a', 'jti-1', 'jkt-1')).toBe('accepted');
      now.mockReturnValue(start + 10_000);
      expect(cache.consume('development:b', 'jti-2', 'jkt-2')).toBe('accepted');
      expect(cache.consume('development:a', 'jti-3', 'jkt-1')).toBe('workload_capacity');

      // A's entry expired; B reusing its (jkt, jti) releases A's quota even though B is full.
      now.mockReturnValue(start + (DPOP_REPLAY_LIFETIME_SECONDS + 1) * 1000);
      expect(cache.consume('development:b', 'jti-1', 'jkt-1')).toBe('workload_capacity');
      expect(cache.consume('development:a', 'jti-4', 'jkt-1')).toBe('accepted');

      // B's entry expires next; pruning it releases B's quota.
      now.mockReturnValue(start + (DPOP_REPLAY_LIFETIME_SECONDS + 1) * 1000 + 10_001);
      expect(cache.consume('development:b', 'jti-5', 'jkt-2')).toBe('accepted');
    } finally {
      now.mockRestore();
    }
  });
});

function pendingDenials(): Promise<Array<{ key: string; count: number }>> {
  return runInDurableObject(getDenialStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ key: string; count: number }>('SELECT key, count FROM denial_window ORDER BY key')
      .toArray()
      .map(row => ({ key: row.key, count: row.count }))
  );
}

function unsignedToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string =>
    btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`;
}
