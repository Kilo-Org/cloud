import { describe, expect, it } from 'vitest';
import { BundleResultSchema } from './bundle';
import {
  PendingIdentityDenialError,
  postStsWithIdentityRetry,
  readBoundedJson,
  type IdentityTokenSource,
} from './http-transport';

describe('readBoundedJson', () => {
  it('accepts a body under the bound', async () => {
    await expect(readBoundedJson(new Response('{"a":1}'), 16, 'bundle')).resolves.toEqual({
      a: 1,
    });
  });

  it('refuses a body over the bound before parsing the whole', async () => {
    await expect(
      readBoundedJson(new Response(`{"a":"${'x'.repeat(64)}"}`), 16, 'bundle')
    ).rejects.toMatchObject({ code: 'malformed_response' });
  });
});

describe('BundleResultSchema bounds', () => {
  const ok = (secrets: Record<string, unknown>) => ({
    status: 'ok',
    workload: 'web',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-12-13T00:00:00.000Z',
    secrets,
    missing: [],
  });

  it('refuses an over-long secret value', () => {
    expect(
      BundleResultSchema.safeParse(ok({ FOO: { value: 'x'.repeat(256 * 1024 + 1), version: 1 } }))
        .success
    ).toBe(false);
  });

  it('refuses too many secrets', () => {
    const secrets: Record<string, unknown> = {};
    for (let index = 0; index <= 1024; index += 1) {
      secrets[`SECRET_${index}`] = { value: 'x', version: 1 };
    }
    expect(BundleResultSchema.safeParse(ok(secrets)).success).toBe(false);
  });
});

describe('postStsWithIdentityRetry onIdentityRejected', () => {
  it('fires when the first refusal lands, before the retry attempt', async () => {
    const order: string[] = [];
    const identity: IdentityTokenSource = Object.assign(async () => 'fresh', {
      invalidate: async () => true,
    });
    let attempts = 0;
    const answer = await postStsWithIdentityRetry<string>({
      identity,
      deadline: Date.now() + 10_000,
      firstToken: 'first',
      attempt: async () => {
        attempts += 1;
        order.push(`attempt:${attempts}`);
        return attempts === 1 ? 'refused' : 'ok';
      },
      classify: answer =>
        answer === 'refused' ? { kind: 'identity_rejected' } : { kind: 'other' },
      freshToken: async () => 'fresh',
      onIdentityRejected: () => {
        order.push('suspended');
      },
    });
    expect(answer).toBe('ok');
    expect(order).toEqual(['attempt:1', 'suspended', 'attempt:2']);
  });

  it('fires again when the retry identity is refused too', async () => {
    let fired = 0;
    const identity: IdentityTokenSource = Object.assign(async () => 'fresh', {
      invalidate: async () => true,
    });
    const answer = await postStsWithIdentityRetry<string>({
      identity,
      deadline: Date.now() + 10_000,
      firstToken: 'first',
      attempt: async () => 'refused',
      classify: answer =>
        answer === 'refused' ? { kind: 'identity_rejected' } : { kind: 'other' },
      freshToken: async () => 'fresh',
      onIdentityRejected: () => {
        fired += 1;
      },
    });
    expect(answer).toBe('refused');
    expect(fired).toBe(2);
  });

  it('does not fire for a non-refusal answer', async () => {
    let fired = false;
    const identity: IdentityTokenSource = async () => 'token';
    await postStsWithIdentityRetry<string>({
      identity,
      deadline: Date.now() + 10_000,
      firstToken: 'token',
      attempt: async () => 'ok',
      classify: () => ({ kind: 'other' }),
      freshToken: async () => 'fresh',
      onIdentityRejected: () => {
        fired = true;
      },
    });
    expect(fired).toBe(false);
  });

  it('still exports the pending denial type used by transports', () => {
    expect(new PendingIdentityDenialError()).toBeInstanceOf(Error);
  });
});
