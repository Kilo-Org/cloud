import { describe, expect, it } from 'vitest';
import {
  InternalReadProxyMintRequestSchema,
  InternalReadProxyTokenSummarySchema,
} from './internal-read-proxy';
import {
  InternalReadProxyR2GetRequestSchema,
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

describe('R2 read proxy contracts', () => {
  it('deduplicates named buckets and requires a binding only for R2', () => {
    const allowedBuckets = [bucket, 'kilo-audit-archive', bucket];
    const parsed = InternalReadProxyMintRequestSchema.parse({
      ...mint,
      service: 'r2',
      allowedBuckets,
    });
    expect(parsed.allowedBuckets).toEqual([bucket, 'kilo-audit-archive']);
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
});
