import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex, sha384Hex, sha512Hex } from './sha256';

describe('sha256Hex', () => {
  it('produces the canonical lowercase hex digest', async () => {
    await expect(sha256Hex('')).resolves.toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    await expect(sha256Hex('test@example.com')).resolves.toBe(
      '973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b'
    );
  });

  it('hashes UTF-8 content consistently with TextEncoder', async () => {
    await expect(sha256Hex('你好')).resolves.toBe(
      '670d9743542cae3ea7ebe36af56bd53648b0a1126162e78d81a32934a711302e'
    );
  });
});

describe('SHA-2 hex digests', () => {
  it.each(['', 'abc', 'café'])('hashes UTF-8 bytes for %j', async value => {
    expect(await sha256Hex(value)).toBe(createHash('sha256').update(value).digest('hex'));
    expect(await sha384Hex(value)).toBe(createHash('sha384').update(value).digest('hex'));
    expect(await sha512Hex(value)).toBe(createHash('sha512').update(value).digest('hex'));
  });
});
