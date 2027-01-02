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

  it('refuses invalid UTF-8 as a malformed response', async () => {
    // Invalid UTF-8 inside a JSON string would parse with U+FFFD under non-fatal decoding.
    const invalid = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
    await expect(readBoundedJson(new Response(invalid), 16, 'bundle')).rejects.toMatchObject({
      code: 'malformed_response',
    });
    await expect(
      readBoundedJson(new Response(invalid, { status: 500 }), 16, 'bundle')
    ).rejects.toMatchObject({ code: 'upstream_unavailable' });
    await expect(
      readBoundedJson(new Response(invalid, { status: 408 }), 16, 'bundle')
    ).rejects.toMatchObject({ code: 'timeout' });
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

  it('bounds secret values by UTF-8 byte length rather than UTF-16 code units', () => {
    const maxBytes = 256 * 1024;
    // '€' is 1 UTF-16 code unit but 3 UTF-8 bytes.
    const threeByteExact = '€'.repeat(Math.floor(maxBytes / 3));
    const threeByteOver = '€'.repeat(Math.floor(maxBytes / 3) + 1);
    expect(threeByteOver.length).toBeLessThan(maxBytes);
    expect(new TextEncoder().encode(threeByteExact).byteLength).toBeLessThanOrEqual(maxBytes);
    expect(new TextEncoder().encode(threeByteOver).byteLength).toBeGreaterThan(maxBytes);
    expect(
      BundleResultSchema.safeParse(ok({ FOO: { value: threeByteExact, version: 1 } })).success
    ).toBe(true);
    expect(
      BundleResultSchema.safeParse(ok({ FOO: { value: threeByteOver, version: 1 } })).success
    ).toBe(false);

    // '😀' is a surrogate pair: 2 UTF-16 code units and 4 UTF-8 bytes.
    const fourByteExact = '😀'.repeat(maxBytes / 4);
    const fourByteOver = `${fourByteExact}a`;
    expect(fourByteOver.length).toBeLessThan(maxBytes);
    expect(new TextEncoder().encode(fourByteExact).byteLength).toBe(maxBytes);
    expect(new TextEncoder().encode(fourByteOver).byteLength).toBe(maxBytes + 1);
    expect(
      BundleResultSchema.safeParse(ok({ FOO: { value: fourByteExact, version: 1 } })).success
    ).toBe(true);
    expect(
      BundleResultSchema.safeParse(ok({ FOO: { value: fourByteOver, version: 1 } })).success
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
