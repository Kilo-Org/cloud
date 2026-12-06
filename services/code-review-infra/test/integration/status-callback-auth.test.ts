import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { describe, expect, it, vi } from 'vitest';
import {
  STATUS_CALLBACK_SCOPE,
  StatusCallbackCredentialError,
  statusCallbackCredential,
} from '../../src/status-callback-auth';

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
    getBundle: vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'kilo-code-review-worker',
      environment: 'production' as const,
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

const derived = () =>
  deriveCallbackToken({
    secret: SECRET,
    scope: 'code-review-status-callback',
    resourceParts: [REVIEW_ID, ATTEMPT_ID],
  });

const proof = () =>
  deriveCallbackToken({
    secret: SECRET,
    scope: 'code-review-attempt-proof',
    resourceParts: [REVIEW_ID, ATTEMPT_ID],
  });

describe('CODE_REVIEW_STATUS_CALLBACK_AUTH', () => {
  it.each([undefined, '', 'legacy'])(
    '%j sends the derived callback token, as before, and mints nothing',
    async mode => {
      const sts = binding(issued);
      const credential = await statusCallbackCredential(
        { CALLBACK_TOKEN_SECRET: SECRET, CODE_REVIEW_STATUS_CALLBACK_AUTH: mode, STS: sts },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        API_URL
      );
      expect(credential).toEqual({ headers: { 'X-Callback-Token': await derived() } });
      expect(sts.mintTokens).not.toHaveBeenCalled();
    }
  );

  it('sends the scoped bearer and a distinct proof for the review attempt', async () => {
    const sts = binding(issued);
    const credential = await statusCallbackCredential(
      { CALLBACK_TOKEN_SECRET: SECRET, CODE_REVIEW_STATUS_CALLBACK_AUTH: 'sts', STS: sts },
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
    expect(sts.mintTokens).toHaveBeenCalledWith({ tokens: [STATUS_CALLBACK_SCOPE] });
    expect(STATUS_CALLBACK_SCOPE).toEqual({
      audience: 'web',
      scope: 'web:code-review.status-callback',
    });
  });

  it.each([undefined, '', 'legacy'])(
    'pins production to STS under selector %j',
    async CODE_REVIEW_STATUS_CALLBACK_AUTH => {
      const sts = binding(issued);
      const credential = await statusCallbackCredential(
        {
          ENVIRONMENT: 'production',
          CALLBACK_TOKEN_SECRET: SECRET,
          CODE_REVIEW_STATUS_CALLBACK_AUTH,
          STS: sts,
        },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        API_URL
      );
      expect(credential.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(sts.mintTokens).toHaveBeenCalledWith({ tokens: [STATUS_CALLBACK_SCOPE] });
    }
  );

  it.each([
    'https://cloud-agent.example.test',
    'https://user:pass@app.kilo.ai',
    'http://app.kilo.ai',
    'https://staging-app.kilo.ai',
  ])('refuses to mint a token for the target %s', async apiUrl => {
    const sts = binding(issued);
    await expect(
      statusCallbackCredential(
        { CALLBACK_TOKEN_SECRET: SECRET, CODE_REVIEW_STATUS_CALLBACK_AUTH: 'sts', STS: sts },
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
        CALLBACK_TOKEN_SECRET: SECRET,
        CODE_REVIEW_STATUS_CALLBACK_AUTH: 'sts',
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
        { CALLBACK_TOKEN_SECRET: SECRET, CODE_REVIEW_STATUS_CALLBACK_AUTH: 'sts' },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        API_URL
      )
    ).rejects.toMatchObject({ reason: 'sts_binding_missing' });
  });

  it.each(['STS', 'dual', 'secrets-store', ' '])('refuses %j', async mode => {
    const sts = binding(issued);
    await expect(
      statusCallbackCredential(
        { CALLBACK_TOKEN_SECRET: SECRET, CODE_REVIEW_STATUS_CALLBACK_AUTH: mode, STS: sts },
        ctx,
        REVIEW_ID,
        ATTEMPT_ID,
        API_URL
      )
    ).rejects.toMatchObject({ reason: 'invalid_auth' });
    expect(sts.mintTokens).not.toHaveBeenCalled();
  });
});
