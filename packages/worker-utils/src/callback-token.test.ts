import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CALLBACK_TOKEN_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
  CODE_REVIEW_STATUS_CALLBACK_SCOPE,
  deriveCallbackToken,
  deriveCallbackTokenV2,
  verifyCallbackToken,
} from './callback-token.js';
import { resetInternalAuthObservation } from './internal-auth-observation.js';

const SECRET = 'test-callback-token-secret';
const BASE_PARAMS = {
  secret: SECRET,
  scope: 'security-analysis-callback',
  resourceParts: ['finding-1'],
} as const;

describe('callback tokens', () => {
  it('emits v2 by default and still verifies legacy v1 bytes bound to version, secret and resource', async () => {
    const message = 'security-analysis-callback:9:finding-1';
    const v1 = createHmac('sha256', SECRET).update(`callback:v1:${message}`).digest('hex');
    const v2 = await deriveCallbackToken(BASE_PARAMS);
    expect(v2).toBe(await deriveCallbackTokenV2(BASE_PARAMS));
    const tag = createHmac('sha384', SECRET).update(`callback:v2:${message}`).digest('hex');
    expect(v2).toBe(`v2.${tag}`);
    for (const token of [v1, v2]) {
      const params = { ...BASE_PARAMS, token };
      expect(await verifyCallbackToken(params)).toBe(true);
      expect(await verifyCallbackToken({ ...params, secret: 'wrong' })).toBe(false);
      expect(await verifyCallbackToken({ ...params, resourceParts: ['finding-2'] })).toBe(false);
    }
    for (const token of [
      v1.slice(1),
      `v2.${v1}`,
      v2.slice(3),
      v2.slice(0, -1),
      `v1.${v2.slice(3)}`,
    ]) {
      expect(await verifyCallbackToken({ ...BASE_PARAMS, token })).toBe(false);
    }
  });

  it('pins the exported code-review callback wire contract', () => {
    expect(CALLBACK_TOKEN_HEADER).toBe('X-Callback-Token');
    expect(CODE_REVIEW_ATTEMPT_PROOF_HEADER).toBe('X-Code-Review-Attempt-Proof');
    expect(CODE_REVIEW_STATUS_CALLBACK_SCOPE).toBe('code-review-status-callback');
    expect(CODE_REVIEW_ATTEMPT_PROOF_SCOPE).toBe('code-review-attempt-proof');
  });

  it('derives the same token for the same scope and resource parts', async () => {
    const first = await deriveCallbackToken(BASE_PARAMS);
    const second = await deriveCallbackToken(BASE_PARAMS);

    expect(first).toMatch(/^v2\.[0-9a-f]{96}$/);
    expect(second).toBe(first);
  });

  it('changes when callback scope or bound resource changes', async () => {
    const token = await deriveCallbackToken(BASE_PARAMS);
    const changedScope = await deriveCallbackToken({
      ...BASE_PARAMS,
      scope: 'code-review-status-callback',
    });
    const changedResource = await deriveCallbackToken({
      ...BASE_PARAMS,
      resourceParts: ['finding-2'],
    });

    expect(changedScope).not.toBe(token);
    expect(changedResource).not.toBe(token);
  });

  it('keeps multi-part bindings unambiguous', async () => {
    const left = await deriveCallbackToken({
      secret: SECRET,
      scope: 'webhook-execution-callback',
      resourceParts: ['user/acme:trigger', 'request-1'],
    });
    const right = await deriveCallbackToken({
      secret: SECRET,
      scope: 'webhook-execution-callback',
      resourceParts: ['user/acme', 'trigger:request-1'],
    });

    expect(left).not.toBe(right);
  });

  it('accepts a valid token', async () => {
    const token = await deriveCallbackToken(BASE_PARAMS);

    await expect(verifyCallbackToken({ ...BASE_PARAMS, token })).resolves.toBe(true);
  });

  it.each([undefined, null, '', '   '])(
    'rejects missing or blank signing secret %j before importing HMAC key',
    async secret => {
      await expect(deriveCallbackToken({ ...BASE_PARAMS, secret })).rejects.toThrow(
        'Callback token secret must be configured and non-empty'
      );
    }
  );

  it.each([undefined, null, '', '   '])(
    'fails closed when verifying with missing or blank secret %j',
    async secret => {
      const token = await deriveCallbackToken(BASE_PARAMS);

      await expect(verifyCallbackToken({ ...BASE_PARAMS, secret, token })).resolves.toBe(false);
    }
  );

  it('does not report an acceptance unless observation is configured', async () => {
    const token = await deriveCallbackToken(BASE_PARAMS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await verifyCallbackToken({ ...BASE_PARAMS, token });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
    resetInternalAuthObservation();
  });

  it('reports an accepted callback token with its scope as the route label', async () => {
    const token = await deriveCallbackToken(BASE_PARAMS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      verifyCallbackToken({
        ...BASE_PARAMS,
        token,
        observation: { receiver: 'web', caller: 'security-auto-analysis' },
      })
    ).resolves.toBe(true);
    await expect(
      verifyCallbackToken({
        ...BASE_PARAMS,
        token: 'c'.repeat(64),
        observation: { receiver: 'web', caller: 'security-auto-analysis' },
      })
    ).resolves.toBe(false);

    expect(
      log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    ).toEqual([
      expect.objectContaining({
        event: 'kilo_internal_auth',
        receiver: 'web',
        route: BASE_PARAMS.scope,
        auth: 'legacy_shared_secret',
        caller: 'security-auto-analysis',
        count: 1,
      }),
    ]);
    log.mockRestore();
    resetInternalAuthObservation();
  });

  it('logs callback_token_v1_verified only when a legacy v1 token is accepted', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const v2Token = await deriveCallbackToken(BASE_PARAMS);
    await expect(verifyCallbackToken({ ...BASE_PARAMS, token: v2Token })).resolves.toBe(true);
    expect(info).not.toHaveBeenCalled();

    const v1Token = createHmac('sha256', SECRET)
      .update('callback:v1:security-analysis-callback:9:finding-1')
      .digest('hex');
    await expect(
      verifyCallbackToken({ ...BASE_PARAMS, token: v1Token, observation: { receiver: 'web' } })
    ).resolves.toBe(true);
    expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'callback_token_v1_verified', scope: BASE_PARAMS.scope, receiver: 'web' },
    ]);
    info.mockImplementation(() => {
      throw new Error('log sink unavailable');
    });
    await expect(
      verifyCallbackToken({ ...BASE_PARAMS, token: v1Token, observation: { receiver: 'web' } })
    ).resolves.toBe(true);
    info.mockRestore();
    resetInternalAuthObservation();
  });

  it.each([undefined, null, '', 'not-hex', 'a'.repeat(63), 'b'.repeat(64)])(
    'rejects absent, malformed, truncated, or wrong token %s',
    async token => {
      await expect(verifyCallbackToken({ ...BASE_PARAMS, token })).resolves.toBe(false);
    }
  );
});
