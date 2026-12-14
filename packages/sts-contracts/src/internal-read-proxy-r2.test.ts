import { describe, expect, it } from 'vitest';
import {
  InternalReadProxyMintRequestSchema,
  InternalReadProxyTokenSummarySchema,
} from './internal-read-proxy';
import {
  INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH,
  InternalReadProxyR2GetRequestSchema,
  InternalReadProxyR2GetResultSchema,
  InternalReadProxyR2ListRequestSchema,
  R2KeySchema,
} from './internal-read-proxy-r2';

const bucket = 'cloud-agent-runtime';
const mint = { name: 'R2 CLI', permissionGeneration: 1 };
const summary = {
  tokenId: '11111111-1111-4111-8111-111111111111',
  name: mint.name,
  lastFour: '1234',
  createdAt: '2026-12-10T00:00:00.000Z',
  expiresAt: '2026-12-17T00:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
};

const getResult = {
  status: 'ok',
  bucket,
  key: 'file',
  offset: 0,
  contentType: 'application/octet-stream',
  durationMs: 1,
};

describe('R2 read proxy contracts', () => {
  it('deduplicates named buckets and requires a binding only for R2', () => {
    const allowedBuckets = [bucket, 'kilocode-sessions', bucket];
    const parsed = InternalReadProxyMintRequestSchema.parse({
      ...mint,
      service: 'r2',
      allowedBuckets,
    });
    expect(parsed.allowedBuckets).toEqual([bucket, 'kilocode-sessions']);
    expect(
      InternalReadProxyTokenSummarySchema.parse({ ...summary, service: 'r2', allowedBuckets })
        .allowedBuckets
    ).toEqual(parsed.allowedBuckets);
    expect(InternalReadProxyMintRequestSchema.parse({ ...mint, service: 'db' })).not.toHaveProperty(
      'allowedBuckets'
    );
    expect(
      InternalReadProxyTokenSummarySchema.parse({ ...summary, service: 'db' })
    ).not.toHaveProperty('allowedBuckets');
  });

  it.each([
    { allowedBuckets: undefined },
    { allowedBuckets: [] },
    { allowedBuckets: ['not-in-catalog'] },
    { allowedBuckets: Array.from({ length: 17 }, () => bucket) },
    { allowedBuckets: ['kilo-audit-archive'] },
    { allowedBuckets: ['user-data-export'] },
    { allowedBuckets: [bucket, 'kilo-audit-archive'] },
  ])('rejects invalid R2 binding $allowedBuckets', ({ allowedBuckets }) => {
    expect(
      InternalReadProxyMintRequestSchema.safeParse({ ...mint, service: 'r2', allowedBuckets })
        .success
    ).toBe(false);
    expect(
      InternalReadProxyTokenSummarySchema.safeParse({ ...summary, service: 'r2', allowedBuckets })
        .success
    ).toBe(false);
  });

  it('rejects restricted export and audit buckets on data-plane requests and results', () => {
    for (const restricted of ['kilo-audit-archive', 'user-data-export'] as const) {
      expect(InternalReadProxyR2ListRequestSchema.safeParse({ bucket: restricted }).success).toBe(
        false
      );
      expect(
        InternalReadProxyR2GetRequestSchema.safeParse({ bucket: restricted, key: 'x' }).success
      ).toBe(false);
      expect(
        InternalReadProxyR2GetResultSchema.safeParse({
          ...getResult,
          bucket: restricted,
          offset: 0,
          length: 0,
          size: 0,
          bodyBase64: '',
        }).success
      ).toBe(false);
    }
  });

  it('rejects bucket bindings on other services', () => {
    expect(
      InternalReadProxyMintRequestSchema.safeParse({
        ...mint,
        service: 'db',
        allowedBuckets: [bucket],
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyTokenSummarySchema.safeParse({
        ...summary,
        service: 'db',
        allowedBuckets: [bucket],
      }).success
    ).toBe(false);
  });

  it('validates UTF-8 byte length, control characters, and whole dot segments', () => {
    expect(R2KeySchema.parse('🪁'.repeat(256))).toBe('🪁'.repeat(256));
    expect(R2KeySchema.parse('.hidden/nested//file..txt')).toBe('.hidden/nested//file..txt');
    for (const key of [
      '',
      '🪁'.repeat(257),
      'line\nbreak',
      'del\u007f',
      '\ud800',
      './x',
      '../x',
      'a/../b',
      'a/.',
    ]) {
      expect(R2KeySchema.safeParse(key).success).toBe(false);
    }
  });

  it('rejects unsafe list prefixes, unexpected fields, and oversized ranges', () => {
    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({ bucket, prefix: 'bad\u0000' }).success
    ).toBe(false);
    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({ bucket, host: 'example.test' }).success
    ).toBe(false);
    expect(InternalReadProxyR2ListRequestSchema.safeParse({ bucket, delimiter: ':' }).success).toBe(
      false
    );
    expect(
      InternalReadProxyR2GetRequestSchema.safeParse({ bucket, key: 'file', length: 1_048_577 })
        .success
    ).toBe(false);
    expect(
      InternalReadProxyR2GetRequestSchema.safeParse({ bucket, key: 'file', offset: -1 }).success
    ).toBe(false);
  });

  it.each([
    { bodyBase64: '', length: 0 },
    { bodyBase64: 'YQ==', length: 1 },
    { bodyBase64: 'YWI=', length: 2 },
    { bodyBase64: 'YWJj', length: 3 },
  ])('requires an exact decoded byte length of $length', ({ length, bodyBase64 }) => {
    const value = { ...getResult, size: length, length, bodyBase64 };
    expect(InternalReadProxyR2GetResultSchema.safeParse(value).success).toBe(true);
    expect(
      InternalReadProxyR2GetResultSchema.safeParse({
        ...value,
        size: length + 1,
        length: length + 1,
      }).success
    ).toBe(false);
  });

  it('rejects malformed or unpadded base64, even when the claimed length looks valid', () => {
    for (const [bodyBase64, length] of [
      ['YWJ\n', 3],
      ['YWI', 2],
      ['Y=I=', 2],
    ]) {
      expect(
        InternalReadProxyR2GetResultSchema.safeParse({
          ...getResult,
          size: length,
          length,
          bodyBase64,
        }).success
      ).toBe(false);
    }
  });

  it('accepts a maximum-sized slice but bounds the encoded body before validating it', () => {
    const length = INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH;
    const maxEncodedLength = Math.ceil(length / 3) * 4;
    const bodyBase64 = `${'A'.repeat(maxEncodedLength - 2)}==`;
    const value = { ...getResult, size: length, length, bodyBase64 };
    expect(InternalReadProxyR2GetResultSchema.safeParse(value).success).toBe(true);
    const oversized = InternalReadProxyR2GetResultSchema.safeParse({
      ...value,
      bodyBase64: 'A'.repeat(maxEncodedLength + 4),
    });
    expect(oversized.error?.issues).toContainEqual(
      expect.objectContaining({ code: 'too_big', path: ['bodyBase64'] })
    );
  });
});
