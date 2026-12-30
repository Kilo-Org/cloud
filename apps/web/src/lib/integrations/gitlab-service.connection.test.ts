import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GitLabCredentialBrokerResult } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type {
  clearGitLabCredentialStatusCache as ClearGitLabCredentialStatusCache,
  invalidateGitLabCredentialStatusCache as InvalidateGitLabCredentialStatusCache,
  isGitLabCredentialConnected as IsGitLabCredentialConnected,
  GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES as MaxEntries,
  GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS as TtlMs,
} from './gitlab-service';

const mockFetchGitLabCredential =
  jest.fn<(...args: unknown[]) => Promise<GitLabCredentialBrokerResult>>();

jest.mock('@/lib/integrations/platforms/gitlab/credential-broker-client', () => ({
  fetchGitLabCredential: (...args: unknown[]) =>
    mockFetchGitLabCredential(...(args as [unknown, unknown])),
}));

// `gitlab-service` imports the db module at load time; the status helper under
// test never touches it, so a stub keeps this suite dependency-free.
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

let isGitLabCredentialConnected: typeof IsGitLabCredentialConnected;
let clearGitLabCredentialStatusCache: typeof ClearGitLabCredentialStatusCache;
let invalidateGitLabCredentialStatusCache: typeof InvalidateGitLabCredentialStatusCache;
let GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES: typeof MaxEntries;
let GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS: typeof TtlMs;

beforeAll(async () => {
  ({
    isGitLabCredentialConnected,
    clearGitLabCredentialStatusCache,
    invalidateGitLabCredentialStatusCache,
    GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES,
    GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS,
  } = await import('./gitlab-service'));
});

describe('isGitLabCredentialConnected', () => {
  const integration = { id: '11111111-1111-4111-8111-111111111111' } as PlatformIntegration;
  const actor = { userId: 'user-1' };

  beforeEach(() => {
    mockFetchGitLabCredential.mockReset();
    clearGitLabCredentialStatusCache();
  });

  const available = {
    status: 'available',
    token: 'token',
    instanceUrl: 'https://gitlab.com',
    glabIsOAuth2: true,
  } as const;

  it('asks the broker to resolve the integration credential', async () => {
    mockFetchGitLabCredential.mockResolvedValue({
      status: 'available',
      token: 'token',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: true,
    });
    await isGitLabCredentialConnected(integration, actor);
    expect(mockFetchGitLabCredential).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ credential: 'integration', integrationId: integration.id }),
      'runtime',
      expect.any(AbortSignal)
    );
  });

  it('answers connected when the broker releases the credential', async () => {
    mockFetchGitLabCredential.mockResolvedValue({
      status: 'available',
      token: 'token',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: true,
    });
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
  });

  it.each(['reconnect_required', 'not_connected'] as const)(
    'answers disconnected on a definitive broker refusal (%s)',
    async status => {
      mockFetchGitLabCredential.mockResolvedValue({ status });
      await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(false);
    }
  );

  it('fails open when the broker is temporarily unavailable', async () => {
    mockFetchGitLabCredential.mockResolvedValue({ status: 'temporarily_unavailable' });
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
  });

  it('caches definitive connected and disconnected outcomes', async () => {
    mockFetchGitLabCredential.mockResolvedValue(available);
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(1);

    const otherIntegration = { id: '22222222-2222-4222-8222-222222222222' } as PlatformIntegration;
    mockFetchGitLabCredential.mockResolvedValue({ status: 'not_connected' });
    await expect(isGitLabCredentialConnected(otherIntegration, actor)).resolves.toBe(false);
    await expect(isGitLabCredentialConnected(otherIntegration, actor)).resolves.toBe(false);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);
  });

  it('does not cache non-definitive outcomes', async () => {
    mockFetchGitLabCredential.mockResolvedValue({ status: 'temporarily_unavailable' });
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);

    mockFetchGitLabCredential.mockResolvedValue({ status: 'invalid_request' });
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(4);
  });

  it('expires cached outcomes after the TTL', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      mockFetchGitLabCredential.mockResolvedValue(available);
      await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
      now.mockReturnValue(1_000 + GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS - 1);
      await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
      expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000 + GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS);
      await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
      expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('keys cached outcomes by integration, actor, and organization', async () => {
    mockFetchGitLabCredential.mockResolvedValue(available);
    await isGitLabCredentialConnected(integration, { userId: 'user-1' });
    await isGitLabCredentialConnected(integration, { userId: 'user-2' });
    await isGitLabCredentialConnected(integration, { userId: 'user-1', organizationId: 'org-1' });
    await isGitLabCredentialConnected(integration, { userId: 'user-1', organizationId: 'org-2' });
    await isGitLabCredentialConnected(
      { id: '22222222-2222-4222-8222-222222222222' } as PlatformIntegration,
      { userId: 'user-1' }
    );
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(5);
    await isGitLabCredentialConnected(integration, { userId: 'user-1', organizationId: 'org-1' });
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(5);
  });

  it('evicts least recently used entries at max capacity', async () => {
    mockFetchGitLabCredential.mockResolvedValue(available);
    for (let i = 0; i < GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES; i++) {
      await isGitLabCredentialConnected(integration, { userId: `user-${i}` });
    }
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(
      GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES
    );
    // Refresh user-0 so user-1 becomes the least recently used entry.
    await isGitLabCredentialConnected(integration, { userId: 'user-0' });
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(
      GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES
    );
    await isGitLabCredentialConnected(integration, { userId: 'user-overflow' });
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(
      GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES + 1
    );
    // user-0 was refreshed and user-1 was evicted.
    await isGitLabCredentialConnected(integration, { userId: 'user-0' });
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(
      GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES + 1
    );
    await isGitLabCredentialConnected(integration, { userId: 'user-1' });
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(
      GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES + 2
    );
  });

  it('invalidates cached outcomes for a mutated integration', async () => {
    mockFetchGitLabCredential.mockResolvedValue(available);
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(true);
    invalidateGitLabCredentialStatusCache(integration.id);
    mockFetchGitLabCredential.mockResolvedValue({ status: 'reconnect_required' });
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(false);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight lookup from repopulating an invalidated entry', async () => {
    const deferred = Promise.withResolvers<GitLabCredentialBrokerResult>();
    mockFetchGitLabCredential.mockReturnValueOnce(deferred.promise);
    const pending = isGitLabCredentialConnected(integration, actor);
    invalidateGitLabCredentialStatusCache(integration.id);
    deferred.resolve(available);
    await expect(pending).resolves.toBe(true);

    mockFetchGitLabCredential.mockResolvedValue({ status: 'reconnect_required' });
    await expect(isGitLabCredentialConnected(integration, actor)).resolves.toBe(false);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);
  });

  it('fails open on a short deadline when the broker hangs', async () => {
    jest.useFakeTimers();
    try {
      mockFetchGitLabCredential.mockReturnValue(
        new Promise(resolve => {
          // Resolves long after the 3s deadline: only the deadline can answer.
          setTimeout(
            () =>
              resolve({
                status: 'available',
                token: 'late',
                instanceUrl: 'https://gitlab.com',
                glabIsOAuth2: true,
              }),
            60_000
          );
        })
      );
      const pending = isGitLabCredentialConnected(integration, actor);
      await jest.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toBe(true);
      const signal = mockFetchGitLabCredential.mock.calls[0]?.[3] as AbortSignal | undefined;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
