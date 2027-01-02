import type { BundleResult, MintRequest, MintResult } from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { describe, expect, it, vi } from 'vitest';
import {
  STATUS_CALLBACK_SCOPE,
  StatusCallbackCredentialError,
  statusCallbackCredential,
  type StatusCallbackEnv,
} from './status-callback-auth';

const SECRET = 'synthetic-callback-secret';
const TOKEN = 'synthetic.status.token';
const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_ID = 'attempt-1';
const API_URL = 'https://app.kilo.ai';
const ctx = { waitUntil: () => {} };

function binding(answer: (request: MintRequest) => MintResult) {
  return {
    mintTokens: vi.fn(async (request: MintRequest) => answer(request)),
    // Production reads its secrets over the same binding; the proof secret comes from the bundle.
    getBundle: vi.fn(async (): Promise<BundleResult> => ({
      status: 'ok',
      workload: 'kilo-code-review-worker',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: { CODE_REVIEW_CALLBACK_TOKEN_SECRET: { value: SECRET, version: 1 } },
      missing: [],
    })),
  };
}

function issued(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token: TOKEN,
      jti: 'jti-1',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function denied(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'denied',
      audience,
      scope,
      reason: 'unknown_scope',
    })),
  };
}

function localEnv(sts?: StatusCallbackEnv['STS']): StatusCallbackEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: SECRET.repeat(2),
    CALLBACK_TOKEN_SECRET: SECRET,
    ENVIRONMENT: 'development',
    ...(sts ? { STS: sts } : {}),
  };
}

const proof = () =>
  deriveCallbackToken({
    secret: SECRET,
    scope: 'code-review-attempt-proof',
    resourceParts: [REVIEW_ID, ATTEMPT_ID],
  });

describe('status callback credentials', () => {
  it('sends the scoped bearer and proof to the loopback web app in local development', async () => {
    const sts = binding(issued);
    const credential = await statusCallbackCredential(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        CALLBACK_TOKEN_SECRET: SECRET,
        ENVIRONMENT: 'development',
        STS: sts,
      },
      ctx,
      REVIEW_ID,
      ATTEMPT_ID,
      'http://localhost:3000'
    );
    expect(credential).toEqual({
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'X-Code-Review-Attempt-Proof': await proof(),
      },
    });
    expect(sts.mintTokens).toHaveBeenCalledWith(
      { tokens: [STATUS_CALLBACK_SCOPE] },
      expect.any(String)
    );
  });

  it.each([
    ['development', 'http://127.0.0.1:3000', undefined],
    ['development', 'http://127.0.0.1:3000', ''],
    ['production', API_URL, undefined],
    ['production', API_URL, ''],
  ] as const)(
    'rejects a missing attempt id before minting in %s for %s',
    async (environment, apiUrl, attemptId) => {
      const sts = binding(issued);
      const write = statusCallbackCredential(
        {
          ENVIRONMENT: environment,
          STS: sts,
        },
        ctx,
        REVIEW_ID,
        attemptId,
        apiUrl
      );
      await expect(write).rejects.toBeInstanceOf(StatusCallbackCredentialError);
      await expect(write).rejects.toMatchObject({ reason: 'attempt_missing' });
      expect(sts.mintTokens).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );

  it('refuses a non-loopback target in local development without minting', async () => {
    const sts = binding(issued);
    await expect(
      statusCallbackCredential(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          CALLBACK_TOKEN_SECRET: SECRET,
          ENVIRONMENT: 'development',
          STS: sts,
        },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        'https://cloud-agent.example.test'
      )
    ).rejects.toMatchObject({ reason: 'origin_mismatch' });
    expect(sts.mintTokens).not.toHaveBeenCalled();
  });

  it('sends the scoped bearer and a distinct proof for the review attempt', async () => {
    const sts = binding(issued);
    const credential = await statusCallbackCredential(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        CALLBACK_TOKEN_SECRET: SECRET,
        ENVIRONMENT: 'production',
        STS: sts,
      },
      ctx,
      REVIEW_ID,
      ATTEMPT_ID,
      API_URL
    );
    expect(credential).toEqual({
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'X-Code-Review-Attempt-Proof': await proof(),
      },
    });
    expect(sts.mintTokens).toHaveBeenCalledWith(
      { tokens: [STATUS_CALLBACK_SCOPE] },
      expect.any(String)
    );
    expect(STATUS_CALLBACK_SCOPE).toEqual({
      audience: 'web',
      scope: 'web:code-review.status-callback',
    });
  });
  it.each([
    'https://cloud-agent.example.test',
    'https://user:pass@app.kilo.ai',
    'http://app.kilo.ai',
    'http://localhost:3000',
    'https://staging-app.kilo.ai',
  ])('refuses to mint a token for the target %s', async apiUrl => {
    const sts = binding(issued);
    await expect(
      statusCallbackCredential(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          CALLBACK_TOKEN_SECRET: SECRET,
          ENVIRONMENT: 'production',
          STS: sts,
        },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        apiUrl
      )
    ).rejects.toMatchObject({ reason: 'origin_mismatch' });
    expect(sts.mintTokens).not.toHaveBeenCalled();
  });

  it('a denied mint refuses the write with its closed reason', async () => {
    const write = statusCallbackCredential(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        CALLBACK_TOKEN_SECRET: SECRET,
        ENVIRONMENT: 'production',
        STS: binding(denied),
      },
      ctx,
      REVIEW_ID,
      ATTEMPT_ID,
      API_URL
    );
    await expect(write).rejects.toBeInstanceOf(StatusCallbackCredentialError);
    await expect(write).rejects.toMatchObject({
      reason: 'token_denied',
      deniedReason: 'unknown_scope',
    });
  });

  it('sts without the STS binding refuses the write', async () => {
    await expect(
      statusCallbackCredential(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          CALLBACK_TOKEN_SECRET: SECRET,
          ENVIRONMENT: 'production',
        },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        API_URL
      )
    ).rejects.toMatchObject({ reason: 'sts_binding_missing' });
  });

  it('refuses the loopback write in development when STS answers unavailable', async () => {
    const sts = binding(() => ({ status: 'unavailable', retryAfterSeconds: 5 }));
    const write = statusCallbackCredential(
      localEnv(sts),
      ctx,
      REVIEW_ID,
      ATTEMPT_ID,
      'http://127.0.0.1:3000'
    );
    await expect(write).rejects.toBeInstanceOf(StatusCallbackCredentialError);
    await expect(write).rejects.toMatchObject({ reason: 'token_unavailable' });
    expect(sts.mintTokens).toHaveBeenCalledWith(
      { tokens: [STATUS_CALLBACK_SCOPE] },
      expect.any(String)
    );
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('refuses the loopback write in development when STS minting rejects', async () => {
    const sts = binding(() => {
      throw new Error('STS transport failed');
    });
    const write = statusCallbackCredential(
      localEnv(sts),
      ctx,
      REVIEW_ID,
      ATTEMPT_ID,
      'http://127.0.0.1:3000'
    );
    await expect(write).rejects.toBeInstanceOf(StatusCallbackCredentialError);
    await expect(write).rejects.toMatchObject({ reason: 'token_unavailable' });
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('refuses the loopback write in development without the STS binding', async () => {
    await expect(
      statusCallbackCredential(localEnv(), ctx, REVIEW_ID, ATTEMPT_ID, 'http://127.0.0.1:3000')
    ).rejects.toMatchObject({ reason: 'sts_binding_missing' });
  });

  it('does not read the callback bundle when the STS binding is missing', async () => {
    let secretReads = 0;
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: SECRET.repeat(2),
      ENVIRONMENT: 'development',
      get CALLBACK_TOKEN_SECRET(): string {
        secretReads += 1;
        throw new Error('callback bundle should not be read');
      },
    } as StatusCallbackEnv;
    await expect(
      statusCallbackCredential(env, ctx, REVIEW_ID, ATTEMPT_ID, 'http://127.0.0.1:3000')
    ).rejects.toMatchObject({ reason: 'sts_binding_missing' });
    expect(secretReads).toBe(0);
  });

  it('starts the callback bundle read before the STS mint completes', async () => {
    let resolveMint!: (result: MintResult) => void;
    const pendingMint = new Promise<MintResult>(resolve => {
      resolveMint = resolve;
    });
    const sts = binding(issued);
    sts.mintTokens.mockImplementationOnce(() => pendingMint);
    const write = statusCallbackCredential(
      {
        STS_BROKER_CALLER_HMAC_KEY: SECRET.repeat(2),
        CALLBACK_TOKEN_SECRET: SECRET,
        ENVIRONMENT: 'production',
        STS: sts,
      },
      ctx,
      REVIEW_ID,
      ATTEMPT_ID,
      API_URL
    );
    await vi.waitFor(() => expect(sts.getBundle).toHaveBeenCalledTimes(1));
    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    resolveMint(issued({ tokens: [STATUS_CALLBACK_SCOPE] }));
    await expect(write).resolves.toEqual({
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'X-Code-Review-Attempt-Proof': await proof(),
      },
    });
  });

  const stsRefusalCases: readonly [
    string,
    (request: MintRequest) => MintResult,
    string | undefined,
  ][] = [
    ['token_denied', request => denied(request), 'unknown_scope'],
    ['token_unavailable', () => ({ status: 'unavailable', retryAfterSeconds: 5 }), undefined],
  ];
  it.each(stsRefusalCases)(
    'keeps the STS refusal %s ahead of a rejected callback bundle read',
    async (reason, answer, deniedReason) => {
      const sts = binding(answer);
      sts.getBundle.mockResolvedValue({ status: 'denied', reason: 'unknown_workload' });
      const write = statusCallbackCredential(
        {
          STS_BROKER_CALLER_HMAC_KEY: SECRET.repeat(2),
          CALLBACK_TOKEN_SECRET: SECRET,
          ENVIRONMENT: 'production',
          STS: sts,
        },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        API_URL
      );
      await expect(write).rejects.toMatchObject({
        name: 'StatusCallbackCredentialError',
        reason,
        ...(deniedReason === undefined ? {} : { deniedReason }),
      });
      expect(sts.getBundle).toHaveBeenCalledTimes(1);
    }
  );
});
