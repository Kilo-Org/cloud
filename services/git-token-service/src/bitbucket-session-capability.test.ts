import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import type * as EncryptionModule from '@kilocode/encryption';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BitbucketSessionCapabilityCodec,
  BitbucketSessionCapabilityError,
  clearBitbucketSessionCapabilityCache,
  createBitbucketSessionCapabilityCache,
  invalidateBitbucketSessionCapability,
  isBitbucketSessionCapability,
} from './bitbucket-session-capability.js';

vi.mock('@kilocode/encryption', async importOriginal => {
  const actual = await importOriginal<typeof EncryptionModule>();
  return {
    ...actual,
    decryptWithSymmetricKey: vi.fn(actual.decryptWithSymmetricKey),
  };
});

const decryptMock = vi.mocked(decryptWithSymmetricKey);

beforeEach(() => {
  clearBitbucketSessionCapabilityCache();
  decryptMock.mockClear();
});

const encryptionKey = Buffer.alloc(32, 7).toString('base64');
const anotherEncryptionKey = Buffer.alloc(32, 8).toString('base64');
const subject = {
  userId: 'user_1',
  orgId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145b',
  integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
  workspaceUuid: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
  workspaceSlug: 'acme',
  repositoryUuid: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145e',
  repositoryFullName: 'acme/widgets',
  tokenDigest: 'f30b0bf364d41460c0119e521d2af8ae7eeacca9745981678d58b07b13c94edf',
  outboundContainerId: 'outbound-container-1',
} as const;

describe('BitbucketSessionCapabilityCodec', () => {
  it('produces an opaque four-hour prefixed capability that round-trips', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-31T12:00:00.000Z'));
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);

    const capability = codec.issue(subject);

    expect(capability).toMatch(/^kbb1\./);
    expect(isBitbucketSessionCapability(capability)).toBe(true);
    // The raw workspace/token material must not appear in the opaque capability.
    expect(capability).not.toContain('user_1');
    expect(capability).not.toContain('acme/widgets');
    expect(capability).not.toContain(subject.tokenDigest);
    expect(codec.decode(capability)).toEqual({
      purpose: 'bitbucket_scm_session',
      version: 1,
      ...subject,
      issuedAt: Date.parse('2026-05-31T12:00:00.000Z'),
      expiresAt: Date.parse('2026-05-31T16:00:00.000Z'),
    });
    vi.useRealTimers();
  });

  it('round-trips an OAuth credential identity inside the opaque capability', () => {
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
    const oauthCredentialId = 'oauth-credential-1';
    const capability = codec.issue({ ...subject, oauthCredentialId });

    expect(capability).toMatch(/^kbb1\./);
    expect(capability).not.toContain(oauthCredentialId);
    expect(codec.decode(capability)).toMatchObject({ ...subject, oauthCredentialId });
  });

  it('round-trips an optional review scope inside the opaque capability', () => {
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue({ ...subject, reviewScope: { pullRequestId: 42 } });

    expect(capability).toMatch(/^kbb1\./);
    expect(codec.decode(capability)).toMatchObject({
      ...subject,
      reviewScope: { pullRequestId: 42 },
    });
  });

  it.each([
    { oauthCredentialId: '' },
    { oauthCredentialId: null },
    { oauthCredentialId: 42 },
    { oauthCredentialId: 'oauth-credential-1', tokenDigest: undefined },
    { oauthCredentialId: 'oauth-credential-1', tokenDigest: 'invalid-digest' },
    { oauthCredentialId: 'oauth-credential-1', unexpected: true },
    { reviewScope: null },
    { reviewScope: { pullRequestId: 0 } },
    { reviewScope: { pullRequestId: 1.5 } },
    { reviewScope: { pullRequestId: 42, unexpected: true } },
  ])('rejects malformed OAuth capability claims %#', overrides => {
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
    const capability = `kbb1.${encryptWithSymmetricKey(
      JSON.stringify({
        purpose: 'bitbucket_scm_session',
        version: 1,
        ...subject,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60 * 60 * 1000,
        ...overrides,
      }),
      encryptionKey
    )}`;

    expect(() => codec.decode(capability)).toThrow(
      new BitbucketSessionCapabilityError('invalid_capability')
    );
  });

  it('rejects a capability encrypted with a different key', () => {
    const capability = new BitbucketSessionCapabilityCodec(encryptionKey).issue(subject);
    expect(() =>
      new BitbucketSessionCapabilityCodec(anotherEncryptionKey).decode(capability)
    ).toThrow(new BitbucketSessionCapabilityError('invalid_capability'));
  });

  it('rejects a value without the bitbucket prefix', () => {
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
    expect(isBitbucketSessionCapability('kgl2.something')).toBe(false);
    expect(() => codec.decode('kgl2.something')).toThrow(
      new BitbucketSessionCapabilityError('invalid_capability')
    );
  });

  it.each([undefined, 'oauth-credential-1'])(
    'rejects an expired capability with OAuth identity %s',
    oauthCredentialId => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-31T12:00:00.000Z'));
      const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
      const capability = codec.issue({ ...subject, oauthCredentialId });

      vi.setSystemTime(new Date('2026-05-31T16:00:00.001Z'));
      expect(() => codec.decode(capability)).toThrow(
        new BitbucketSessionCapabilityError('expired_capability')
      );
      vi.useRealTimers();
    }
  );
});

describe('validated Bitbucket capability cache', () => {
  const start = new Date('2026-05-31T12:00:00.000Z');
  const fourHours = 4 * 60 * 60 * 1000;

  function freezeClock(time = start) {
    vi.useFakeTimers();
    vi.setSystemTime(time);
  }

  it('reuses validated claims across codec instances and skips decryption work', () => {
    freezeClock();
    const capability = new BitbucketSessionCapabilityCodec(encryptionKey).issue(subject);
    decryptMock.mockClear();

    const first = new BitbucketSessionCapabilityCodec(encryptionKey).decode(capability);
    const second = new BitbucketSessionCapabilityCodec(encryptionKey).decode(capability);
    const third = new BitbucketSessionCapabilityCodec(encryptionKey).decode(capability);

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(decryptMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('enforces claim expiry on every cache hit and evicts expired entries', () => {
    freezeClock();
    const cache = createBitbucketSessionCapabilityCache({ ttlMs: 24 * 60 * 60 * 1000 });
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey, cache);
    const capability = codec.issue(subject);
    decryptMock.mockClear();

    expect(codec.decode(capability)).toMatchObject({ ...subject });
    expect(decryptMock).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);

    vi.setSystemTime(new Date(start.getTime() + fourHours));
    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'expired_capability' })
    );
    expect(decryptMock).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    vi.useRealTimers();
  });

  it('re-decodes after the insertion-based cache TTL elapses', () => {
    freezeClock();
    const cache = createBitbucketSessionCapabilityCache({ ttlMs: 1000 });
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey, cache);
    const capability = codec.issue(subject);
    decryptMock.mockClear();

    codec.decode(capability);
    vi.setSystemTime(new Date(start.getTime() + 600));
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(start.getTime() + 1000));
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('evicts the least recently used entry beyond maxEntries', () => {
    freezeClock();
    const cache = createBitbucketSessionCapabilityCache({
      maxEntries: 2,
      ttlMs: 24 * 60 * 60 * 1000,
    });
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey, cache);
    const firstCapability = codec.issue(subject);
    const secondCapability = codec.issue(subject);
    const thirdCapability = codec.issue(subject);
    decryptMock.mockClear();

    codec.decode(firstCapability);
    codec.decode(secondCapability);
    expect(decryptMock).toHaveBeenCalledTimes(2);

    codec.decode(firstCapability);
    expect(decryptMock).toHaveBeenCalledTimes(2);

    codec.decode(thirdCapability);
    expect(decryptMock).toHaveBeenCalledTimes(3);
    expect(cache.size).toBe(2);

    codec.decode(firstCapability);
    expect(decryptMock).toHaveBeenCalledTimes(3);

    codec.decode(secondCapability);
    expect(decryptMock).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('never returns a cached capability decoded under a different encryption key', () => {
    freezeClock();
    const capability = new BitbucketSessionCapabilityCodec(encryptionKey).issue(subject);
    decryptMock.mockClear();

    new BitbucketSessionCapabilityCodec(encryptionKey).decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(1);

    expect(() =>
      new BitbucketSessionCapabilityCodec(anotherEncryptionKey).decode(capability)
    ).toThrowError(expect.objectContaining({ reason: 'invalid_capability' }));
    expect(decryptMock).toHaveBeenCalledTimes(2);

    new BitbucketSessionCapabilityCodec(encryptionKey).decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('supports explicit per-capability invalidation and full clearing', () => {
    freezeClock();
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue(subject);
    decryptMock.mockClear();

    codec.decode(capability);
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(1);

    invalidateBitbucketSessionCapability(capability);
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(2);

    clearBitbucketSessionCapabilityCache();
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('deeply freezes cached claims including nested review scope', () => {
    freezeClock();
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey);
    const decoded = codec.decode(codec.issue({ ...subject, reviewScope: { pullRequestId: 42 } }));

    expect(Object.isFrozen(decoded)).toBe(true);
    expect(Object.isFrozen(decoded.reviewScope)).toBe(true);
    expect(() => {
      (decoded as { workspaceSlug: string }).workspaceSlug = 'mutated';
    }).toThrow(TypeError);
    expect(() => {
      (decoded.reviewScope as { pullRequestId: number }).pullRequestId = 7;
    }).toThrow(TypeError);
    vi.useRealTimers();
  });

  it('does not cache invalid or expired capabilities', () => {
    freezeClock();
    const issuedAt = Date.now();
    const serializedClaims = JSON.stringify({
      purpose: 'another_use',
      version: 1,
      ...subject,
      issuedAt,
      expiresAt: issuedAt + 60_000,
    });
    const capability = `kbb1.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;
    const cache = createBitbucketSessionCapabilityCache({ ttlMs: 24 * 60 * 60 * 1000 });
    const codec = new BitbucketSessionCapabilityCodec(encryptionKey, cache);
    decryptMock.mockClear();

    expect(() => codec.decode(capability)).toThrow(
      new BitbucketSessionCapabilityError('invalid_capability')
    );
    expect(() => codec.decode(capability)).toThrow(
      new BitbucketSessionCapabilityError('invalid_capability')
    );
    expect(decryptMock).toHaveBeenCalledTimes(2);

    const validCapability = codec.issue(subject);
    expect(codec.decode(validCapability)).toMatchObject({ ...subject });
    vi.setSystemTime(new Date(start.getTime() + fourHours));
    expect(() => codec.decode(validCapability)).toThrow(
      new BitbucketSessionCapabilityError('expired_capability')
    );
    expect(decryptMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });
});
