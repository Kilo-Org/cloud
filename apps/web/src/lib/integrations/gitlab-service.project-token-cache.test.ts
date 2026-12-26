import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type * as AdapterModule from '@/lib/integrations/platforms/gitlab/adapter';
import type * as ForgeGrantModule from '@/lib/integrations/platforms/gitlab/forge-grant';
import type * as ProjectTokenHandlesModule from '@/lib/integrations/platforms/gitlab/project-token-handles';
import type { GitLabCredentialBrokerResult } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import type { StoredProjectCredential } from '@/lib/integrations/platforms/gitlab/project-credential-lifecycle';
import type * as GitLabService from './gitlab-service';

const mockFetchGitLabCredential =
  jest.fn<(...args: unknown[]) => Promise<GitLabCredentialBrokerResult>>();
const mockValidateProjectAccessToken =
  jest.fn<(...args: unknown[]) => Promise<AdapterModule.GitLabProjectAccessTokenValidation>>();
const mockGitLabForgeBearer =
  jest.fn<(...args: unknown[]) => Promise<ForgeGrantModule.GitLabForgeGrantBearer>>();
const mockGetStoredProjectCredential =
  jest.fn<(...args: unknown[]) => Promise<StoredProjectCredential | null>>();
const mockListProjectIdsWithStoredTokens = jest.fn<(...args: unknown[]) => Promise<string[]>>();
const mockLoadStoredProjectTokenSnapshot =
  jest.fn<(...args: unknown[]) => Promise<ProjectTokenHandlesModule.StoredProjectTokenSnapshot>>();
const mockRemoveStoredProjectAccessToken =
  jest.fn<(...args: unknown[]) => Promise<ProjectTokenHandlesModule.StoredProjectTokenRemoval>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

jest.mock('@/lib/integrations/platforms/gitlab/credential-broker-client', () => ({
  fetchGitLabCredential: (...args: unknown[]) => mockFetchGitLabCredential(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual<typeof AdapterModule>('@/lib/integrations/platforms/gitlab/adapter'),
  validateProjectAccessToken: (...args: unknown[]) => mockValidateProjectAccessToken(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/forge-grant', () => ({
  ...jest.requireActual<typeof ForgeGrantModule>('@/lib/integrations/platforms/gitlab/forge-grant'),
  gitLabForgeBearer: (...args: unknown[]) => mockGitLabForgeBearer(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/project-token-handles', () => ({
  ...jest.requireActual<typeof ProjectTokenHandlesModule>(
    '@/lib/integrations/platforms/gitlab/project-token-handles'
  ),
  getStoredProjectCredential: (...args: unknown[]) => mockGetStoredProjectCredential(...args),
  listProjectIdsWithStoredTokens: (...args: unknown[]) =>
    mockListProjectIdsWithStoredTokens(...args),
  loadStoredProjectTokenSnapshot: (...args: unknown[]) =>
    mockLoadStoredProjectTokenSnapshot(...args),
  removeStoredProjectAccessToken: (...args: unknown[]) =>
    mockRemoveStoredProjectAccessToken(...args),
}));

let getOrCreateProjectAccessToken: typeof GitLabService.getOrCreateProjectAccessToken;
let settleStoredProjectTokens: typeof GitLabService.settleStoredProjectTokens;
let clearGitLabProjectTokenValidationCache: typeof GitLabService.clearGitLabProjectTokenValidationCache;
let readGitLabProjectTokenValidationCache: typeof GitLabService.readGitLabProjectTokenValidationCache;
let writeGitLabProjectTokenValidationCache: typeof GitLabService.writeGitLabProjectTokenValidationCache;
let invalidateGitLabProjectTokenValidationCache: typeof GitLabService.invalidateGitLabProjectTokenValidationCache;
let GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_MAX_ENTRIES: typeof GitLabService.GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_MAX_ENTRIES;
let GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS: typeof GitLabService.GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS;

beforeAll(async () => {
  ({
    getOrCreateProjectAccessToken,
    settleStoredProjectTokens,
    clearGitLabProjectTokenValidationCache,
    readGitLabProjectTokenValidationCache,
    writeGitLabProjectTokenValidationCache,
    invalidateGitLabProjectTokenValidationCache,
    GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_MAX_ENTRIES,
    GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS,
  } = await import('./gitlab-service'));
});

const integrationId = '11111111-1111-4111-8111-111111111111';
const credentialId = '22222222-2222-4222-8222-222222222222';
const actor = { userId: 'user-1' };

const integration = {
  id: integrationId,
  platform_account_id: '123',
  platform_installation_id: null,
  integration_type: 'pat',
  metadata: { gitlab_instance_url: 'https://gitlab.com' },
  owned_by_user_id: 'user-1',
  owned_by_organization_id: null,
} as unknown as PlatformIntegration;

const storedCredential: StoredProjectCredential = {
  credentialId,
  credentialVersion: 3,
  tokenId: 777,
  expiresAt: '2099-01-01',
  authorizedAccountId: '123',
  unusable: false,
};

const cacheKey = {
  integrationId,
  projectId: '42',
  credentialId,
  credentialVersion: 3,
  instanceUrl: 'https://gitlab.com',
};

describe('GitLab project token validation cache', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearGitLabProjectTokenValidationCache();
    mockGitLabForgeBearer.mockResolvedValue({
      kind: 'token',
      token: 'grant-proof',
      actor,
    });
    mockFetchGitLabCredential.mockResolvedValue({
      status: 'available',
      token: 'glpat-fixture00',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: false,
      credentialId,
      credentialVersion: 3,
    });
    mockValidateProjectAccessToken.mockResolvedValue({ status: 'valid' });
    mockGetStoredProjectCredential.mockResolvedValue(storedCredential);
    mockListProjectIdsWithStoredTokens.mockResolvedValue(['42']);
    mockLoadStoredProjectTokenSnapshot.mockResolvedValue({
      projectIds: ['42'],
      credentials: new Map([['42', { status: 'found', credential: storedCredential }]]),
    });
    mockRemoveStoredProjectAccessToken.mockResolvedValue({ outcome: 'removed' });
  });

  it('reuses a confirmed valid probe outcome on healthy runtime reads', async () => {
    await expect(getOrCreateProjectAccessToken(integration, 42, actor)).resolves.toBe(
      'glpat-fixture00'
    );
    await expect(getOrCreateProjectAccessToken(integration, 42, actor)).resolves.toBe(
      'glpat-fixture00'
    );

    expect(mockValidateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);
  });

  it('never caches an unverified probe outcome', async () => {
    mockValidateProjectAccessToken.mockResolvedValue({
      status: 'unverified',
      reason: 'transport',
    });

    await getOrCreateProjectAccessToken(integration, 42, actor);
    await getOrCreateProjectAccessToken(integration, 42, actor);

    // validateStoredProjectAccessToken retries each unverified probe once.
    expect(mockValidateProjectAccessToken).toHaveBeenCalledTimes(4);
  });

  it('threads the resolved forge bearer into the runtime broker read', async () => {
    await getOrCreateProjectAccessToken(integration, 42, actor);

    expect(mockGitLabForgeBearer).toHaveBeenCalledTimes(1);
    expect(mockFetchGitLabCredential).toHaveBeenCalledWith(
      actor,
      { credential: 'project-exact', integrationId, projectId: '42' },
      'runtime',
      undefined,
      { kind: 'token', token: 'grant-proof', actor }
    );
  });

  it('expires cached outcomes after the TTL', () => {
    const now = 1_000_000;
    writeGitLabProjectTokenValidationCache(cacheKey, now);

    expect(
      readGitLabProjectTokenValidationCache(
        cacheKey,
        now + GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS - 1
      )
    ).toBe(true);
    expect(
      readGitLabProjectTokenValidationCache(
        cacheKey,
        now + GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS
      )
    ).toBe(false);
  });

  it('evicts the least recently used entry at the bounded size', () => {
    const now = 1_000_000;
    for (let index = 0; index < GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_MAX_ENTRIES; index += 1) {
      writeGitLabProjectTokenValidationCache({ ...cacheKey, projectId: String(index) }, now);
    }

    const oldest = { ...cacheKey, projectId: '0' };
    expect(readGitLabProjectTokenValidationCache(oldest, now)).toBe(true);
    writeGitLabProjectTokenValidationCache({ ...cacheKey, projectId: 'overflow' }, now);

    expect(readGitLabProjectTokenValidationCache(oldest, now)).toBe(true);
    expect(readGitLabProjectTokenValidationCache({ ...cacheKey, projectId: '1' }, now)).toBe(false);
  });

  it('invalidates a cached outcome when settlement retains the project handles', async () => {
    const now = 1_000_000;
    writeGitLabProjectTokenValidationCache(cacheKey, now);
    mockRemoveStoredProjectAccessToken.mockImplementationOnce(async () => {
      // A concurrent runtime read repopulates the cache while the revocation
      // is in flight, before this outcome keeps the stored row.
      writeGitLabProjectTokenValidationCache(cacheKey, now);
      return { outcome: 'retained', retryable: false, reason: 'provider_rejected' };
    });

    await expect(settleStoredProjectTokens(integration, 'glpat-fixture00')).resolves.toMatchObject({
      retained: 1,
      blocking: [{ projectId: '42', reason: 'provider_rejected' }],
    });
    expect(readGitLabProjectTokenValidationCache(cacheKey, now)).toBe(false);
  });

  it('rejects malformed integration metadata before resolving a stored credential', async () => {
    const malformed = {
      ...integration,
      metadata: { gitlab_instance_url: 42 },
    } as unknown as PlatformIntegration;

    await expect(getOrCreateProjectAccessToken(malformed, 42, actor)).rejects.toThrow(
      'GitLab metadata gitlab_instance_url must be a string'
    );
    expect(mockGetStoredProjectCredential).not.toHaveBeenCalled();
  });

  it('rejects non-object integration metadata before resolving a stored credential', async () => {
    const malformed = {
      ...integration,
      metadata: 'not-an-object',
    } as unknown as PlatformIntegration;

    await expect(getOrCreateProjectAccessToken(malformed, 42, actor)).rejects.toThrow(
      'Invalid GitLab integration metadata'
    );
    expect(mockGetStoredProjectCredential).not.toHaveBeenCalled();
  });

  it('invalidates cached outcomes per integration and project', () => {
    const now = 1_000_000;
    const otherProject = { ...cacheKey, projectId: '43' };
    const otherIntegration = {
      ...cacheKey,
      integrationId: '33333333-3333-4333-8333-333333333333',
    };
    writeGitLabProjectTokenValidationCache(cacheKey, now);
    writeGitLabProjectTokenValidationCache(otherProject, now);
    writeGitLabProjectTokenValidationCache(otherIntegration, now);

    invalidateGitLabProjectTokenValidationCache(integrationId, '42');
    expect(readGitLabProjectTokenValidationCache(cacheKey, now)).toBe(false);
    expect(readGitLabProjectTokenValidationCache(otherProject, now)).toBe(true);
    expect(readGitLabProjectTokenValidationCache(otherIntegration, now)).toBe(true);

    invalidateGitLabProjectTokenValidationCache(integrationId);
    expect(readGitLabProjectTokenValidationCache(otherProject, now)).toBe(false);
    expect(readGitLabProjectTokenValidationCache(otherIntegration, now)).toBe(true);
  });
});
