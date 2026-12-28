import { describe, expect, it, vi } from 'vitest';
import {
  LOCAL_STS_ISSUER,
  WORKER_ENV_ERROR_MESSAGE,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import {
  SenderCredentialError,
  billingSideEffectsCredential,
  isNonRetryableSenderCredentialError,
  kiloclawPlatformCredential,
} from './sender-auth.js';
import type { BillingWorkerEnv } from './types.js';

const MINTED = 'minted.billing.token';
const WEB_URL = 'https://app.kilo.ai/api/internal/kiloclaw/billing-side-effects';

function issue(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: MINTED,
      jti: 'jti-billing',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function unavailable(): MintResult {
  return { status: 'unavailable', retryAfterSeconds: 5 };
}

function deny(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'denied' as const,
      audience,
      scope,
      reason: 'scope_not_allowed' as const,
    })),
  };
}

/**
 * A production env whose STS bundle refuses `INTERNAL_API_SECRET`: any secret read rejects, so a
 * resolved credential proves the sender minted instead. A fresh binding per env keeps the token
 * client's per-binding cache from leaking between cases.
 */
function productionEnv(answer: (request: MintRequest) => MintResult = issue) {
  const getBundle = vi.fn(async () => ({
    status: 'ok' as const,
    workload: 'kiloclaw-billing',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: {},
    missing: ['INTERNAL_API_SECRET'],
  }));
  const mintTokens = vi.fn(async (request: MintRequest) => answer(request));
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'production',
    STS: { getBundle, mintTokens },
  } as unknown as BillingWorkerEnv;
  return { env, getBundle, mintTokens };
}

describe('billing senders in production', () => {
  it('sends an STS bearer to the web side-effects route without reading the internal secret', async () => {
    const { env, getBundle, mintTokens } = productionEnv();

    const credential = await billingSideEffectsCredential(env, WEB_URL);

    expect(credential).toEqual({ header: 'authorization', value: `Bearer ${MINTED}` });
    expect(mintTokens.mock.calls[0][0].tokens).toEqual([
      { audience: 'web', scope: 'web:kiloclaw.billing-side-effects.write' },
    ]);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('sends an STS bearer to KiloClaw platform routes without reading the internal secret', async () => {
    const { env, getBundle, mintTokens } = productionEnv();

    const credential = await kiloclawPlatformCredential(env);

    expect(credential).toEqual({ header: 'authorization', value: `Bearer ${MINTED}` });
    expect(mintTokens.mock.calls[0][0].tokens).toEqual([
      { audience: 'kiloclaw', scope: 'kiloclaw:platform.lifecycle.write' },
    ]);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('fails non-retryably on a denied token and never falls back to the internal secret', async () => {
    const { env, getBundle } = productionEnv(deny);

    const failure = await kiloclawPlatformCredential(env).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SenderCredentialError);
    expect(failure).toMatchObject({ reason: 'token_denied', retryable: false });
    expect(isNonRetryableSenderCredentialError(failure)).toBe(true);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('fails retryably with token_unavailable on both senders when STS gives no token in time', async () => {
    for (const read of [
      () => billingSideEffectsCredential(productionEnv(unavailable).env, WEB_URL),
      () => kiloclawPlatformCredential(productionEnv(unavailable).env),
    ]) {
      const failure = await read().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SenderCredentialError);
      expect(failure).toMatchObject({ reason: 'token_unavailable', retryable: true });
      expect(isNonRetryableSenderCredentialError(failure)).toBe(false);
    }
  });

  it('fails non-retryably on a denied billing side-effects token', async () => {
    const { env, getBundle } = productionEnv(deny);

    const failure = await billingSideEffectsCredential(env, WEB_URL).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(SenderCredentialError);
    expect(failure).toMatchObject({ reason: 'token_denied', retryable: false });
    expect(isNonRetryableSenderCredentialError(failure)).toBe(true);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('fails non-retryably without the STS binding', async () => {
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
    } as unknown as BillingWorkerEnv;

    const failure = await kiloclawPlatformCredential(env).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SenderCredentialError);
    expect(failure).toMatchObject({ reason: 'sts_binding_missing', retryable: false });
    expect(isNonRetryableSenderCredentialError(failure)).toBe(true);
  });

  it('fails non-retryably without the STS binding on the billing side-effects sender', async () => {
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
    } as unknown as BillingWorkerEnv;

    const failure = await billingSideEffectsCredential(env, WEB_URL).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(SenderCredentialError);
    expect(failure).toMatchObject({ reason: 'sts_binding_missing', retryable: false });
    expect(isNonRetryableSenderCredentialError(failure)).toBe(true);
  });
});

describe('billing senders in local development', () => {
  it('sends an STS bearer to KiloClaw platform routes without reading the internal secret', async () => {
    const { env, mintTokens } = productionEnv();
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'kiloclaw-billing',
      environment: 'development' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: { INTERNAL_API_SECRET: { value: 'dev-internal-secret', version: 1 } },
      missing: [],
    }));
    const devEnv = {
      ...env,
      WORKER_ENV: 'development',
      STS: {
        getBundle,
        mintTokens,
      },
    } as unknown as BillingWorkerEnv;

    await expect(kiloclawPlatformCredential(devEnv)).resolves.toEqual({
      header: 'authorization',
      value: `Bearer ${MINTED}`,
    });
    expect(mintTokens.mock.calls[0][0].tokens).toEqual([
      { audience: 'kiloclaw', scope: 'kiloclaw:platform.lifecycle.write' },
    ]);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('sends an STS bearer to a loopback web billing side-effects route with loopback STS', async () => {
    const { env, mintTokens } = productionEnv();
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'kiloclaw-billing',
      environment: 'development' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: { INTERNAL_API_SECRET: { value: 'dev-internal-secret', version: 1 } },
      missing: [],
    }));
    const devEnv = {
      ...env,
      WORKER_ENV: 'development',
      STS_ISSUER: LOCAL_STS_ISSUER,
      STS: {
        getBundle,
        mintTokens,
      },
    } as unknown as BillingWorkerEnv;

    await expect(
      billingSideEffectsCredential(devEnv, 'http://localhost:3000/api/internal/kiloclaw/billing')
    ).resolves.toEqual({
      header: 'authorization',
      value: `Bearer ${MINTED}`,
    });
    expect(mintTokens.mock.calls[0][0].tokens).toEqual([
      { audience: 'web', scope: 'web:kiloclaw.billing-side-effects.write' },
    ]);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('fails non-retryably with origin_mismatch for loopback web billing side effects without loopback STS or in production', async () => {
    const { env: prod, mintTokens: prodMint } = productionEnv();
    const prodWithLoopbackIssuer = {
      ...prod,
      STS_ISSUER: LOCAL_STS_ISSUER,
    } as unknown as BillingWorkerEnv;
    const { env: devBase, mintTokens: devMint } = productionEnv();
    const devWithoutLoopbackIssuer = {
      ...devBase,
      WORKER_ENV: 'development',
    } as unknown as BillingWorkerEnv;

    for (const [env, mintTokens] of [
      [prodWithLoopbackIssuer, prodMint],
      [devWithoutLoopbackIssuer, devMint],
    ] as const) {
      const failure = await billingSideEffectsCredential(
        env,
        'http://localhost:3000/api/internal/kiloclaw/billing'
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SenderCredentialError);
      expect(failure).toMatchObject({ reason: 'origin_mismatch', retryable: false });
      expect(isNonRetryableSenderCredentialError(failure)).toBe(true);
      expect(mintTokens).not.toHaveBeenCalled();
    }
  });

  it('fails non-retryably without the STS binding in development', async () => {
    const devEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'development',
      STS_ISSUER: LOCAL_STS_ISSUER,
    } as unknown as BillingWorkerEnv;

    for (const read of [
      () => kiloclawPlatformCredential(devEnv),
      () =>
        billingSideEffectsCredential(devEnv, 'http://localhost:3000/api/internal/kiloclaw/billing'),
    ]) {
      const failure = await read().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SenderCredentialError);
      expect(failure).toMatchObject({ reason: 'sts_binding_missing', retryable: false });
      expect(isNonRetryableSenderCredentialError(failure)).toBe(true);
    }
  });
});

describe('billing senders fail closed on invalid WORKER_ENV', () => {
  it.each([undefined, '', 'staging', 'Production'])(
    'rejects WORKER_ENV %j on both senders without minting or reading secrets',
    async workerEnv => {
      const { env: base, getBundle, mintTokens } = productionEnv();
      const env = {
        ...base,
        WORKER_ENV: workerEnv,
        STS_ISSUER: LOCAL_STS_ISSUER,
      } as unknown as BillingWorkerEnv;

      await expect(billingSideEffectsCredential(env, WEB_URL)).rejects.toThrow(
        WORKER_ENV_ERROR_MESSAGE
      );
      await expect(
        billingSideEffectsCredential(env, 'http://localhost:3000/api/internal/kiloclaw/billing')
      ).rejects.toThrow(WORKER_ENV_ERROR_MESSAGE);
      await expect(kiloclawPlatformCredential(env)).rejects.toThrow(WORKER_ENV_ERROR_MESSAGE);
      expect(mintTokens).not.toHaveBeenCalled();
      expect(getBundle).not.toHaveBeenCalled();
    }
  );
});
