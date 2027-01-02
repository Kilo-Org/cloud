import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import { GITHUB_APP_TYPES } from '@kilocode/worker-utils/github-authorization';
import type * as EncryptionModule from '@kilocode/encryption';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearGitHubSessionCapabilityCache,
  createGitHubSessionCapabilityCache,
  GitHubSessionCapabilityCodec,
  GitHubSessionCapabilityError,
  invalidateGitHubSessionCapability,
  normalizeGitHubRepository,
} from './github-session-capability.js';

vi.mock('@kilocode/encryption', async importOriginal => {
  const actual = await importOriginal<typeof EncryptionModule>();
  return {
    ...actual,
    decryptWithSymmetricKey: vi.fn(actual.decryptWithSymmetricKey),
  };
});

const decryptMock = vi.mocked(decryptWithSymmetricKey);

beforeEach(() => {
  clearGitHubSessionCapabilityCache();
  decryptMock.mockClear();
});

const encryptionKey = Buffer.alloc(32, 7).toString('base64');
const anotherEncryptionKey = Buffer.alloc(32, 8).toString('base64');
const claims = {
  userId: 'user_1',
  outboundContainerId: 'outbound-container-1',
  orgId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145b',
  integrationId: 'a65bf5a4-00f7-4a80-8841-4212d4fa9ede',
  owner: 'acme',
  repo: 'widgets',
  source: 'user',
  identity: {
    installationId: 'installation_1',
    accountLogin: 'acme',
    appType: 'standard',
    gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    commitCoAuthor: {
      name: 'kiloconnect[bot]',
      email: '240665456+kiloconnect[bot]@users.noreply.github.com',
    },
  },
} as const;

describe('GitHubSessionCapabilityCodec', () => {
  it('accepts every canonical GitHub App type and rejects unknown app types', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);

    for (const appType of GITHUB_APP_TYPES) {
      const decoded = codec.decode(
        codec.issue({ ...claims, identity: { ...claims.identity, appType } })
      );
      expect(decoded.identity.appType).toBe(appType);
    }

    expect(() =>
      codec.issue({
        ...claims,
        identity: { ...claims.identity, appType: 'enterprise' as never },
      })
    ).toThrowError(GitHubSessionCapabilityError);
  });

  it('rejects repository-only authority on a user-source capability', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    expect(() => codec.issue({ ...claims, permissionScope: 'repository' })).toThrow();
  });

  it('rejects issuance without a container binding', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);

    expect(() => codec.issue({ ...claims, outboundContainerId: '' })).toThrowError(
      expect.objectContaining({ reason: 'capability_configuration_error' })
    );
  });
  it('produces an opaque prefixed capability with time-bounded bound claims', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-30T12:00:00.000Z'));
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);

    const capability = codec.issue(claims);
    const decoded = codec.decode(capability);

    expect(capability).toMatch(/^kgh2\./);
    expect(capability).not.toContain('user_1');
    expect(capability).not.toContain('acme');
    expect(decoded).toEqual({
      purpose: 'github_scm_session',
      version: 2,
      userId: 'user_1',
      outboundContainerId: claims.outboundContainerId,
      orgId: claims.orgId,
      integrationId: claims.integrationId,
      owner: 'acme',
      repo: 'widgets',
      source: 'user',
      identity: claims.identity,
      issuedAt: Date.parse('2026-05-30T12:00:00.000Z'),
      expiresAt: Date.parse('2026-05-30T16:00:00.000Z'),
    });
    vi.useRealTimers();
  });

  it('rejects a legacy unbound capability', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const issuedAt = Date.now();
    const legacyClaims = {
      purpose: 'github_scm_session',
      version: 1,
      userId: 'user_1',
      owner: 'acme',
      repo: 'widgets',
      source: 'installation',
      identity: claims.identity,
      issuedAt,
      expiresAt: issuedAt + 60_000,
    };
    const capability = `kgh1.${encryptWithSymmetricKey(JSON.stringify(legacyClaims), encryptionKey)}`;

    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
  });

  it('continues decoding existing claims without an integration ID', () => {
    const { integrationId: _integrationId, ...existingClaims } = claims;
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);

    const decoded = codec.decode(codec.issue(existingClaims));

    expect(decoded).not.toHaveProperty('integrationId');
  });

  it('rejects an overlong container-bound capability', () => {
    const issuedAt = Date.now();
    const serializedClaims = JSON.stringify({
      purpose: 'github_scm_session',
      version: 2,
      ...claims,
      issuedAt,
      expiresAt: issuedAt + 4 * 60 * 60 * 1000 + 1,
    });
    const capability = `kgh2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;

    expect(() => new GitHubSessionCapabilityCodec(encryptionKey).decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
  });

  it('rejects dot repository path segments when issuing and decoding capabilities', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    for (const segment of ['.', '..']) {
      expect(() => codec.issue({ ...claims, owner: segment })).toThrowError(
        expect.objectContaining({ reason: 'invalid_capability' })
      );
      expect(() => codec.issue({ ...claims, repo: segment })).toThrowError(
        expect.objectContaining({ reason: 'invalid_capability' })
      );
      const issuedAt = Date.now();
      const serializedClaims = JSON.stringify({
        purpose: 'github_scm_session',
        version: 2,
        ...claims,
        owner: segment,
        issuedAt,
        expiresAt: issuedAt + 60_000,
      });
      const capability = `kgh2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;
      expect(() => codec.decode(capability)).toThrowError(
        expect.objectContaining({ reason: 'invalid_capability' })
      );
    }
  });

  it('preserves whitespace normalization for repository claims', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const decoded = codec.decode(codec.issue({ ...claims, owner: ' acme ', repo: ' widgets ' }));
    expect(decoded).toMatchObject({ owner: 'acme', repo: 'widgets' });

    const issuedAt = Date.now();
    const serializedClaims = JSON.stringify({
      purpose: 'github_scm_session',
      version: 2,
      ...claims,
      owner: ' acme ',
      repo: ' widgets ',
      issuedAt,
      expiresAt: issuedAt + 60_000,
    });
    const capability = `kgh2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;
    expect(codec.decode(capability)).toMatchObject({ owner: 'acme', repo: 'widgets' });
  });

  it('rejects dot repository path segments when normalizing repositories', () => {
    expect(normalizeGitHubRepository('./widgets')).toBeNull();
    expect(normalizeGitHubRepository('acme/..')).toBeNull();
    expect(normalizeGitHubRepository('..')).toBeNull();
    expect(normalizeGitHubRepository(' Acme / Widgets ')).toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('rejects expired and tampered capabilities', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-30T12:00:00.000Z'));
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue(claims);

    vi.setSystemTime(new Date('2026-05-30T15:59:59.999Z'));
    expect(codec.decode(capability)).toMatchObject({ source: 'user' });

    vi.setSystemTime(new Date('2026-05-30T16:00:00.000Z'));
    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'expired_capability' })
    );
    const changedOffset = capability.lastIndexOf('.') + 4;
    const changedCharacter = capability[changedOffset] === 'A' ? 'B' : 'A';
    const tampered = `${capability.slice(0, changedOffset)}${changedCharacter}${capability.slice(changedOffset + 1)}`;
    expect(() => codec.decode(tampered)).toThrowError(GitHubSessionCapabilityError);
    expect(() => codec.decode(`${capability}corrupted`)).toThrowError(GitHubSessionCapabilityError);
    vi.useRealTimers();
  });

  it('does not decode a capability with a different valid encryption key', () => {
    const capability = new GitHubSessionCapabilityCodec(encryptionKey).issue(claims);

    expect(() =>
      new GitHubSessionCapabilityCodec(anotherEncryptionKey).decode(capability)
    ).toThrowError(expect.objectContaining({ reason: 'invalid_capability' }));
  });

  it('rejects decrypted claims with another purpose', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const serializedClaims = JSON.stringify({
      purpose: 'another_use',
      version: 2,
      userId: 'user_1',
      outboundContainerId: claims.outboundContainerId,
      owner: 'acme',
      repo: 'widgets',
      source: 'installation',
      identity: {
        installationId: 'installation_1',
        accountLogin: 'acme',
        appType: 'standard',
        gitAuthor: {
          name: 'kiloconnect[bot]',
          email: '240665456+kiloconnect[bot]@users.noreply.github.com',
        },
      },
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const capability = `kgh2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;

    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
  });
});

describe('read-only GitHub capability', () => {
  const subject = {
    ...claims,
    source: 'installation',
    identity: {
      installationId: claims.identity.installationId,
      accountLogin: claims.identity.accountLogin,
      appType: claims.identity.appType,
      gitAuthor: claims.identity.gitAuthor,
    },
    accessPurpose: 'workflow',
    readOnly: true,
    repositoryId: 42,
  } as const;

  it.each([
    { orgId: undefined },
    { integrationId: undefined },
    { repositoryId: undefined },
    { accessPurpose: 'agent' as const },
    { source: 'user' as const },
    { identity: claims.identity },
    {
      signing: {
        authorizationId: claims.orgId,
        githubUserId: '234',
        connectionGeneration: claims.integrationId,
        signingKeyVersion: 1,
      },
    },
  ])('rejects invalid sealed read-only properties at mint and decode: %j', override => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const invalid = { ...subject, ...override };
    expect(() => codec.issue(invalid)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
    const issuedAt = Date.now();
    const payload = JSON.stringify({
      ...invalid,
      purpose: 'github_scm_session',
      version: 2,
      issuedAt,
      expiresAt: issuedAt + 1000,
    });
    expect(() =>
      codec.decode(`kgh2.${encryptWithSymmetricKey(payload, encryptionKey)}`)
    ).toThrowError(expect.objectContaining({ reason: 'invalid_capability' }));
  });
});

describe('validated capability cache', () => {
  const start = new Date('2026-05-30T12:00:00.000Z');
  const fourHours = 4 * 60 * 60 * 1000;

  function freezeClock(time = start) {
    vi.useFakeTimers();
    vi.setSystemTime(time);
  }

  it('reuses validated claims across codec instances and skips decryption work', () => {
    freezeClock();
    const capability = new GitHubSessionCapabilityCodec(encryptionKey).issue(claims);
    decryptMock.mockClear();

    const first = new GitHubSessionCapabilityCodec(encryptionKey).decode(capability);
    const second = new GitHubSessionCapabilityCodec(encryptionKey).decode(capability);
    const third = new GitHubSessionCapabilityCodec(encryptionKey).decode(capability);

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(decryptMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('enforces claim expiry on every cache hit and evicts expired entries', () => {
    freezeClock();
    const cache = createGitHubSessionCapabilityCache({ ttlMs: 24 * 60 * 60 * 1000 });
    const codec = new GitHubSessionCapabilityCodec(encryptionKey, cache);
    const capability = codec.issue(claims);
    decryptMock.mockClear();

    expect(codec.decode(capability)).toMatchObject({ source: 'user' });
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

  it('re-decodes after the cache TTL elapses', () => {
    freezeClock();
    const cache = createGitHubSessionCapabilityCache({ ttlMs: 1000 });
    const codec = new GitHubSessionCapabilityCodec(encryptionKey, cache);
    const capability = codec.issue(claims);
    decryptMock.mockClear();

    codec.decode(capability);
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(start.getTime() + 1000));
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('evicts the least recently used entry beyond maxEntries', () => {
    freezeClock();
    const cache = createGitHubSessionCapabilityCache({
      maxEntries: 2,
      ttlMs: 24 * 60 * 60 * 1000,
    });
    const codec = new GitHubSessionCapabilityCodec(encryptionKey, cache);
    const firstCapability = codec.issue(claims);
    const secondCapability = codec.issue(claims);
    const thirdCapability = codec.issue(claims);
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
    const capability = new GitHubSessionCapabilityCodec(encryptionKey).issue(claims);
    decryptMock.mockClear();

    new GitHubSessionCapabilityCodec(encryptionKey).decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(1);

    expect(() =>
      new GitHubSessionCapabilityCodec(anotherEncryptionKey).decode(capability)
    ).toThrowError(expect.objectContaining({ reason: 'invalid_capability' }));
    expect(decryptMock).toHaveBeenCalledTimes(2);

    new GitHubSessionCapabilityCodec(encryptionKey).decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('supports explicit per-capability invalidation and full clearing', () => {
    freezeClock();
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue(claims);
    decryptMock.mockClear();

    codec.decode(capability);
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(1);

    invalidateGitHubSessionCapability(capability);
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(2);

    clearGitHubSessionCapabilityCache();
    codec.decode(capability);
    expect(decryptMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('deeply freezes cached claims', () => {
    freezeClock();
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const decoded = codec.decode(codec.issue(claims));

    expect(Object.isFrozen(decoded)).toBe(true);
    expect(Object.isFrozen(decoded.identity)).toBe(true);
    expect(Object.isFrozen(decoded.identity.gitAuthor)).toBe(true);
    expect(() => {
      (decoded as { owner: string }).owner = 'mutated';
    }).toThrow(TypeError);
    vi.useRealTimers();
  });

  it('does not cache invalid capabilities', () => {
    freezeClock();
    const issuedAt = Date.now();
    const serializedClaims = JSON.stringify({
      purpose: 'another_use',
      version: 2,
      ...claims,
      issuedAt,
      expiresAt: issuedAt + 60_000,
    });
    const capability = `kgh2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    decryptMock.mockClear();

    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
    expect(decryptMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe('task-bound GitHub capability', () => {
  const taskGrant = {
    revision: 1 as const,
    scopeId: 'fixture-scope',
    taskRef: 'refs/heads/kilo/task',
    repository: { id: 101, nodeId: 'R_fixture_a', owner: claims.owner, name: claims.repo },
  };
  it('seals stable repository identity, task ref, scope, and revision under the v3 marker', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue({ ...claims, taskGrant });
    expect(capability).toMatch(/^kgh3\./);
    expect(codec.decode(capability)).toMatchObject({
      version: 3,
      outboundContainerId: claims.outboundContainerId,
      taskGrant,
    });
  });
  it('requires an allocation and matching repository identity', () => {
    const codec = new GitHubSessionCapabilityCodec(encryptionKey);
    expect(() => codec.issue({ ...claims, outboundContainerId: '', taskGrant })).toThrow(
      GitHubSessionCapabilityError
    );
    expect(() =>
      codec.issue({
        ...claims,
        taskGrant: { ...taskGrant, repository: { ...taskGrant.repository, name: 'replacement' } },
      })
    ).toThrow(GitHubSessionCapabilityError);
  });
});
