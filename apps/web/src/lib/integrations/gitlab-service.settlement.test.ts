import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { platform_access_token_credentials, type PlatformIntegration } from '@kilocode/db/schema';
import type * as AdapterModule from '@/lib/integrations/platforms/gitlab/adapter';
import type * as ForgeGrantModule from '@/lib/integrations/platforms/gitlab/forge-grant';
import type * as GitLabService from './gitlab-service';

type MockCredentialRow = Record<string, unknown> & { provider_resource_id: string | null };

const mockDbState = {
  metadata: {} as Record<string, unknown>,
  credentialRows: [] as MockCredentialRow[],
  credentialSelects: 0,
  transactions: 0,
  metadataUpdates: 0,
  failCredentialSelect: false,
  failTransaction: false,
  onMetadataTransaction: null as (() => void) | null,
};

function mockQueryResult<T>(rows: readonly T[]) {
  return Object.assign(Promise.resolve([...rows]), {
    limit: async (limit: number) => rows.slice(0, limit),
  });
}

const mockDb = {
  select: () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table !== platform_access_token_credentials) {
          throw new Error('unexpected table select');
        }
        mockDbState.credentialSelects += 1;
        if (mockDbState.failCredentialSelect) {
          throw new Error('database connection lost');
        }
        return mockQueryResult(mockDbState.credentialRows);
      },
    }),
  }),
  transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
    mockDbState.transactions += 1;
    if (mockDbState.failTransaction) {
      throw new Error('metadata transaction failed');
    }
    mockDbState.onMetadataTransaction?.();
    let metadata = mockDbState.metadata;
    let wroteMetadata = false;
    const tx = {
      execute: async () => undefined,
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ metadata }],
          }),
        }),
      }),
      update: () => ({
        set: (patch: { metadata: Record<string, unknown> }) => ({
          where: async () => {
            metadata = patch.metadata;
            wroteMetadata = true;
            mockDbState.metadataUpdates += 1;
          },
        }),
      }),
    };
    const result = await callback(tx);
    if (wroteMetadata) mockDbState.metadata = metadata;
    return result;
  },
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: mockDb }));

jest.mock('@/lib/integrations/platforms/gitlab/credential-broker-client', () => ({
  fetchGitLabCredential: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual<typeof AdapterModule>('@/lib/integrations/platforms/gitlab/adapter'),
}));

jest.mock('@/lib/integrations/platforms/gitlab/forge-grant', () => ({
  ...jest.requireActual<typeof ForgeGrantModule>('@/lib/integrations/platforms/gitlab/forge-grant'),
}));

let settleStoredProjectTokens: typeof GitLabService.settleStoredProjectTokens;
let clearGitLabProjectTokenValidationCache: typeof GitLabService.clearGitLabProjectTokenValidationCache;
let readGitLabProjectTokenValidationCache: typeof GitLabService.readGitLabProjectTokenValidationCache;
let writeGitLabProjectTokenValidationCache: typeof GitLabService.writeGitLabProjectTokenValidationCache;

const integrationId = '11111111-1111-4111-8111-111111111111';
const instanceUrl = 'https://gitlab.com';

function credentialRow(
  projectId: string,
  overrides: Record<string, unknown> = {}
): MockCredentialRow {
  return {
    id: `credential-${projectId}`,
    platform_integration_id: integrationId,
    owned_by_organization_id: null,
    platform: null,
    integration_type: null,
    token_encrypted: 'project-token-envelope',
    expires_at: null,
    provider_credential_type: 'project_access_token',
    provider_resource_id: projectId,
    provider_base_url: instanceUrl,
    authorized_by_user_id: null,
    provider_metadata: {
      providerCredentialId: '700',
      expiresOn: '2099-01-01',
    },
    provider_scopes: ['api'],
    provider_verified_at: null,
    credential_version: 2,
    last_validated_at: null,
    last_used_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as MockCredentialRow;
}

function integrationWith(
  metadata: Record<string, unknown>
): Pick<PlatformIntegration, 'id' | 'metadata'> {
  return {
    id: integrationId,
    metadata: structuredClone(metadata),
  } as Pick<PlatformIntegration, 'id' | 'metadata'>;
}

beforeEach(() => {
  mockDbState.metadata = {};
  mockDbState.credentialRows = [];
  mockDbState.credentialSelects = 0;
  mockDbState.transactions = 0;
  mockDbState.metadataUpdates = 0;
  mockDbState.failCredentialSelect = false;
  mockDbState.failTransaction = false;
  mockDbState.onMetadataTransaction = null;
});

beforeEach(async () => {
  ({
    settleStoredProjectTokens,
    clearGitLabProjectTokenValidationCache,
    readGitLabProjectTokenValidationCache,
    writeGitLabProjectTokenValidationCache,
  } = await import('./gitlab-service'));
  clearGitLabProjectTokenValidationCache();
});

describe('settleStoredProjectTokens without a resolved credential', () => {
  it('loads credentials in one query and drops all unrevokable entries in one transaction', async () => {
    const legacyEntries = {
      '11': { token: 'legacy-no-id-11' },
      '12': { token: 'legacy-no-id-12' },
      '13': { token: 'legacy-revocable', token_id: 901 },
      '14': { token: 'legacy-with-credential' },
      '15': { token: 'legacy-with-unreadable-credential' },
      '16': { token: 'legacy-with-retained-handle' },
      '18': { token: 'legacy-with-unreadable-token-id' },
    };
    mockDbState.metadata = {
      gitlab_instance_url: instanceUrl,
      auth_type: 'pat',
      unrelated: 'keep',
      project_tokens: structuredClone(legacyEntries),
      unrevoked_project_token_ids: {
        '16': [{ tokenId: 555, instanceUrl }],
      },
    };
    mockDbState.credentialRows = [
      credentialRow('14'),
      credentialRow('15', { provider_metadata: { expiresOn: '2099-01-01' } }),
      credentialRow('17'),
      credentialRow('18', {
        provider_metadata: { providerCredentialId: '9007199254740993', expiresOn: '2099-01-01' },
      }),
    ];
    const integration = integrationWith(mockDbState.metadata);

    const result = await settleStoredProjectTokens(integration, undefined);

    expect(mockDbState.credentialSelects).toBe(1);
    expect(mockDbState.transactions).toBe(1);
    expect(mockDbState.metadataUpdates).toBe(1);
    expect(result).toEqual({
      revoked: 0,
      scrubbed: 3,
      retained: 6,
      unattempted: 6,
      blocking: expect.arrayContaining([
        { projectId: '13', reason: 'no_credential' },
        { projectId: '14', reason: 'no_credential' },
        { projectId: '15', reason: 'stored_credential_unreadable' },
        { projectId: '16', reason: 'no_credential' },
        { projectId: '17', reason: 'no_credential' },
        { projectId: '18', reason: 'stored_credential_unreadable' },
      ]),
    });
    expect(result?.blocking).toHaveLength(6);
    expect(mockDbState.metadata).toEqual({
      gitlab_instance_url: instanceUrl,
      auth_type: 'pat',
      unrelated: 'keep',
      project_tokens: {
        '13': legacyEntries['13'],
        '14': legacyEntries['14'],
        '15': legacyEntries['15'],
        '18': legacyEntries['18'],
      },
      unrevoked_project_token_ids: {
        '16': [{ tokenId: 555, instanceUrl }],
      },
    });
  });

  it('runs no metadata transaction when no legacy entry is droppable', async () => {
    const metadata = {
      gitlab_instance_url: instanceUrl,
      project_tokens: {
        '13': { token: 'legacy-revocable', token_id: 901 },
      },
    };
    mockDbState.metadata = structuredClone(metadata);
    mockDbState.credentialRows = [credentialRow('14')];
    const integration = integrationWith(metadata);

    const result = await settleStoredProjectTokens(integration, undefined, {
      missingCredentialReason: 'credential_unresolved',
    });

    expect(mockDbState.credentialSelects).toBe(1);
    expect(mockDbState.transactions).toBe(0);
    expect(mockDbState.metadata).toEqual(metadata);
    expect(result).toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 2,
      unattempted: 2,
      blocking: [
        { projectId: '13', reason: 'credential_unresolved' },
        { projectId: '14', reason: 'credential_unresolved' },
      ],
    });
  });

  it('keeps blocking projects whose retained handle survives the credential-free drop', async () => {
    mockDbState.metadata = {
      gitlab_instance_url: instanceUrl,
      project_tokens: {
        '21': { token: 'legacy-no-id-21' },
        '22': { token: 'legacy-no-id-22' },
        '23': { token: 'legacy-no-id-23' },
      },
      unrevoked_project_token_ids: {
        '21': [{ tokenId: 701, instanceUrl }],
        '23': [{ tokenId: 703, instanceUrl }],
      },
    };
    const integration = integrationWith(mockDbState.metadata);

    const result = await settleStoredProjectTokens(integration, undefined, {
      missingCredentialReason: 'credential_unresolved',
    });

    expect(result?.scrubbed).toBe(3);
    expect(result?.retained).toBe(2);
    expect(result?.unattempted).toBe(2);
    expect(result?.blocking).toEqual(
      expect.arrayContaining([
        { projectId: '21', reason: 'credential_unresolved' },
        { projectId: '23', reason: 'credential_unresolved' },
      ])
    );
    expect(result?.blocking).toHaveLength(2);
    expect(mockDbState.metadata).toEqual({
      gitlab_instance_url: instanceUrl,
      project_tokens: {},
      unrevoked_project_token_ids: {
        '21': [{ tokenId: 701, instanceUrl }],
        '23': [{ tokenId: 703, instanceUrl }],
      },
    });
  });

  it('reads retained handles once for every project in the credential-free drop', async () => {
    async function settleWithRetainedHandles(projectIds: readonly string[]) {
      const projectTokens = Object.fromEntries(
        projectIds.map(projectId => [projectId, { token: `legacy-no-id-${projectId}` }])
      );
      const retainedHandles = Object.fromEntries(
        projectIds.map((projectId, index) => [projectId, [{ tokenId: 700 + index, instanceUrl }]])
      );
      mockDbState.metadata = {
        gitlab_instance_url: instanceUrl,
        project_tokens: projectTokens,
        unrevoked_project_token_ids: retainedHandles,
      };
      mockDbState.credentialRows = [];
      mockDbState.transactions = 0;
      mockDbState.metadataUpdates = 0;
      let retainedHandleReads = 0;
      const integration = {
        id: integrationId,
        metadata: {
          gitlab_instance_url: instanceUrl,
          project_tokens: projectTokens,
          get unrevoked_project_token_ids() {
            retainedHandleReads += 1;
            return retainedHandles;
          },
        },
      } as Pick<PlatformIntegration, 'id' | 'metadata'>;

      const result = await settleStoredProjectTokens(integration, undefined);
      return { result, retainedHandleReads };
    }

    const single = await settleWithRetainedHandles(['21']);
    const several = await settleWithRetainedHandles(['21', '22', '23']);

    // The retained handles are parsed for the whole drop, not once per project.
    expect(several.retainedHandleReads).toBe(single.retainedHandleReads);
    expect(several.result?.scrubbed).toBe(3);
    expect(several.result?.retained).toBe(3);
    expect(mockDbState.metadata).toEqual({
      gitlab_instance_url: instanceUrl,
      project_tokens: {},
      unrevoked_project_token_ids: {
        '21': [{ tokenId: 700, instanceUrl }],
        '22': [{ tokenId: 701, instanceUrl }],
        '23': [{ tokenId: 702, instanceUrl }],
      },
    });
  });

  it('invalidates the validation cache for a settled project', async () => {
    mockDbState.metadata = {
      gitlab_instance_url: instanceUrl,
      project_tokens: {
        '11': { token: 'legacy-no-id-11' },
      },
    };
    const cacheKey = {
      integrationId,
      projectId: '11',
      credentialId: 'credential-11',
      credentialVersion: 2,
      instanceUrl,
    };
    const now = 1_000_000;
    let cacheRepopulated = false;
    // Repopulate after settleStoredProjectTokens invalidates the whole
    // integration at entry, so only the per-project cleanup can clear it.
    mockDbState.onMetadataTransaction = () => {
      cacheRepopulated = true;
      writeGitLabProjectTokenValidationCache(cacheKey, now);
    };
    const integration = integrationWith(mockDbState.metadata);

    const result = await settleStoredProjectTokens(integration, undefined);

    expect(result?.scrubbed).toBe(1);
    expect(cacheRepopulated).toBe(true);
    expect(readGitLabProjectTokenValidationCache(cacheKey, now)).toBe(false);
  });

  it('isolates a failed metadata transaction per droppable project', async () => {
    const originalMetadata = {
      gitlab_instance_url: instanceUrl,
      project_tokens: {
        '11': { token: 'legacy-no-id-11' },
        '12': { token: 'legacy-no-id-12' },
        '15': { token: 'legacy-with-unreadable-credential' },
      },
    };
    mockDbState.metadata = structuredClone(originalMetadata);
    mockDbState.credentialRows = [
      credentialRow('15', { provider_metadata: { expiresOn: '2099-01-01' } }),
      credentialRow('14'),
    ];
    mockDbState.failTransaction = true;
    const integration = integrationWith(originalMetadata);

    const result = await settleStoredProjectTokens(integration, undefined, {
      missingCredentialReason: 'credential_unresolved',
    });

    expect(mockDbState.credentialSelects).toBe(1);
    expect(mockDbState.transactions).toBe(1);
    expect(mockDbState.metadata).toEqual(originalMetadata);
    expect(result).toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 4,
      unattempted: 4,
      blocking: expect.arrayContaining([
        { projectId: '11', reason: 'not_attempted' },
        { projectId: '12', reason: 'not_attempted' },
        { projectId: '14', reason: 'credential_unresolved' },
        { projectId: '15', reason: 'stored_credential_unreadable' },
      ]),
    });
    expect(result?.blocking).toHaveLength(4);
  });

  it('returns null when the bulk credential load fails', async () => {
    const metadata = {
      gitlab_instance_url: instanceUrl,
      project_tokens: { '11': { token: 'legacy-no-id-11' } },
    };
    mockDbState.metadata = structuredClone(metadata);
    mockDbState.failCredentialSelect = true;
    const integration = integrationWith(metadata);

    await expect(settleStoredProjectTokens(integration, undefined)).resolves.toBeNull();

    expect(mockDbState.credentialSelects).toBe(1);
    expect(mockDbState.transactions).toBe(0);
    expect(mockDbState.metadata).toEqual(metadata);
  });
});
