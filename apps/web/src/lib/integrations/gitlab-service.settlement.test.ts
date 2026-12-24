import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type * as AdapterModule from '@/lib/integrations/platforms/gitlab/adapter';
import type * as ForgeGrantModule from '@/lib/integrations/platforms/gitlab/forge-grant';
import type * as ProjectTokenHandlesModule from '@/lib/integrations/platforms/gitlab/project-token-handles';
import type { StoredProjectCredential } from '@/lib/integrations/platforms/gitlab/project-credential-lifecycle';
import type { GitLabCredentialBrokerResult } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import type * as GitLabService from './gitlab-service';

const mockSelect = jest.fn<(...args: unknown[]) => unknown>();
const mockTransaction =
  jest.fn<(callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>>();
const mockFetchGitLabCredential =
  jest.fn<(...args: unknown[]) => Promise<GitLabCredentialBrokerResult>>();
const mockGetStoredProjectCredential =
  jest.fn<(...args: unknown[]) => Promise<StoredProjectCredential | null>>();
const mockRemoveStoredProjectAccessToken =
  jest.fn<(...args: unknown[]) => Promise<ProjectTokenHandlesModule.StoredProjectTokenRemoval>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (...args: unknown[]) => mockSelect(...args),
    transaction: (...args: unknown[]) =>
      mockTransaction(args[0] as (tx: unknown) => Promise<unknown>),
  },
}));

jest.mock('@/lib/integrations/platforms/gitlab/credential-broker-client', () => ({
  fetchGitLabCredential: (...args: unknown[]) => mockFetchGitLabCredential(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual<typeof AdapterModule>('@/lib/integrations/platforms/gitlab/adapter'),
}));

jest.mock('@/lib/integrations/platforms/gitlab/forge-grant', () => ({
  ...jest.requireActual<typeof ForgeGrantModule>('@/lib/integrations/platforms/gitlab/forge-grant'),
}));

jest.mock('@/lib/integrations/platforms/gitlab/project-token-handles', () => ({
  ...jest.requireActual<typeof ProjectTokenHandlesModule>(
    '@/lib/integrations/platforms/gitlab/project-token-handles'
  ),
  getStoredProjectCredential: (...args: unknown[]) => mockGetStoredProjectCredential(...args),
  removeStoredProjectAccessToken: (...args: unknown[]) =>
    mockRemoveStoredProjectAccessToken(...args),
}));

let settleStoredProjectTokens: typeof GitLabService.settleStoredProjectTokens;

beforeAll(async () => {
  ({ settleStoredProjectTokens } = await import('./gitlab-service'));
});

const integrationId = '11111111-1111-4111-8111-111111111111';

function createIntegration(metadata: Record<string, unknown>): PlatformIntegration {
  return {
    id: integrationId,
    platform_account_id: '123',
    platform_installation_id: null,
    integration_type: 'pat',
    metadata,
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
  } as unknown as PlatformIntegration;
}

function credentialRow(projectId: string, providerMetadata: Record<string, unknown>) {
  return {
    id: `credential-${projectId}`,
    platform_integration_id: integrationId,
    token_encrypted: 'project-token-envelope',
    expires_at: null,
    provider_credential_type: 'project_access_token',
    provider_resource_id: projectId,
    provider_base_url: 'https://gitlab.com',
    authorized_by_user_id: null,
    provider_metadata: providerMetadata,
    provider_scopes: ['api'],
    provider_verified_at: '2026-07-13T12:00:00.000Z',
    credential_version: 5,
    last_validated_at: '2026-07-13T12:00:00.000Z',
    last_used_at: null,
    created_at: '2026-07-13T12:00:00.000Z',
    updated_at: '2026-07-13T12:00:00.000Z',
  };
}

const validCredentialRow = (projectId: string) =>
  credentialRow(projectId, { providerCredentialId: '746', expiresOn: '2032-06-30' });

const unreadableCredentialRow = (projectId: string) =>
  credentialRow(projectId, { expiresOn: '2032-06-30' });

type Store = { metadata: Record<string, unknown>; updates: number };

let store: Store;
let credentialRows: unknown[];

function createTx() {
  return {
    execute: async () => undefined,
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => ({ for: async () => [{ metadata: store.metadata }] }),
        }),
      }),
    }),
    update: () => ({
      set: (values: { metadata: Record<string, unknown> }) => ({
        where: async () => {
          store.updates += 1;
          store.metadata = values.metadata;
        },
      }),
    }),
  };
}

function setup(options: { metadata: Record<string, unknown>; rows?: unknown[] }): void {
  store = { metadata: options.metadata, updates: 0 };
  credentialRows = options.rows ?? [];
}

beforeEach(() => {
  jest.clearAllMocks();
  setup({ metadata: {} });
  mockSelect.mockImplementation(() => ({
    from: () => ({
      where: async () => credentialRows,
    }),
  }));
  mockTransaction.mockImplementation(async callback => callback(createTx()));
  mockGetStoredProjectCredential.mockResolvedValue(null);
  mockRemoveStoredProjectAccessToken.mockResolvedValue({ outcome: 'removed' });
});

describe('credential-free settleStoredProjectTokens', () => {
  it('loads credentials and drops unrevokable metadata entries in single batches', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: {
          '42': {
            token: 'glpat-fixture01',
            expires_at: '2027-07-13',
            created_at: '2026-07-13T00:00:00.000Z',
            name: 'Kilo Code Review Bot',
          },
          '43': {
            token: 'glpat-fixture02',
            expires_at: '2027-07-13',
            created_at: '2026-07-13T00:00:00.000Z',
            name: 'Kilo Code Review Bot',
          },
          '44': { token_id: 944 },
        },
      },
      rows: [validCredentialRow('46'), unreadableCredentialRow('47')],
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), undefined)
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 2,
      retained: 3,
      unattempted: 3,
      blocking: [
        { projectId: '44', reason: 'no_credential' },
        { projectId: '46', reason: 'no_credential' },
        { projectId: '47', reason: 'stored_credential_unreadable' },
      ],
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(store.updates).toBe(1);
    expect(store.metadata).toEqual({
      gitlab_instance_url: 'https://gitlab.com',
      project_tokens: { '44': { token_id: 944 } },
    });
  });

  it('keeps every revocable handle with the caller reason and opens no metadata transaction', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: { '44': { token_id: 944 } },
        unrevoked_project_token_ids: {
          '45': [{ tokenId: 955, instanceUrl: 'https://gitlab.com' }],
        },
      },
      rows: [validCredentialRow('46')],
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), undefined, {
        missingCredentialReason: 'credential_unresolved',
      })
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 3,
      unattempted: 3,
      blocking: [
        { projectId: '44', reason: 'credential_unresolved' },
        { projectId: '45', reason: 'credential_unresolved' },
        { projectId: '46', reason: 'credential_unresolved' },
      ],
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(store.updates).toBe(0);
  });

  it('marks every unrevokable project not_attempted when the batched cleanup fails', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: {
          '42': { token: 'glpat-fixture01' },
          '43': { token: 'glpat-fixture02' },
          '44': { token_id: 944 },
        },
      },
    });
    mockTransaction.mockRejectedValueOnce(new Error('metadata write failed'));

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), undefined)
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 3,
      unattempted: 3,
      blocking: [
        { projectId: '42', reason: 'not_attempted' },
        { projectId: '43', reason: 'not_attempted' },
        { projectId: '44', reason: 'no_credential' },
      ],
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(store.updates).toBe(0);
  });

  it('keeps a project with both a legacy entry and a retained handle outstanding', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: {
          '42': { token: 'glpat-fixture01' },
        },
        unrevoked_project_token_ids: {
          '42': [{ tokenId: 955, instanceUrl: 'https://gitlab.com' }],
        },
      },
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), undefined)
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 1,
      unattempted: 1,
      blocking: [{ projectId: '42', reason: 'no_credential' }],
    });

    expect(mockTransaction).not.toHaveBeenCalled();
    expect(store.updates).toBe(0);
    expect(store.metadata.project_tokens).toEqual({ '42': { token: 'glpat-fixture01' } });
  });

  it('returns null when the bulk credential load fails', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: { '42': { token_id: 944 } },
      },
    });
    mockSelect.mockImplementationOnce(() => {
      throw new Error('connection terminated unexpectedly');
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), undefined)
    ).resolves.toBeNull();
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

describe('credentialed settleStoredProjectTokens', () => {
  it('prefetches credentials in one query and bounds revocation concurrency', async () => {
    const projectTokens = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [String(42 + index), { token_id: 900 + index }])
    );
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: projectTokens,
      },
    });
    let active = 0;
    let peak = 0;
    mockRemoveStoredProjectAccessToken.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return { outcome: 'removed' };
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), 'glpat-fixture00')
    ).resolves.toEqual({
      revoked: 12,
      scrubbed: 0,
      retained: 0,
      unattempted: 0,
      blocking: [],
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockGetStoredProjectCredential).not.toHaveBeenCalled();
    expect(mockRemoveStoredProjectAccessToken).toHaveBeenCalledTimes(12);
    expect(peak).toBe(5);
    for (const [, , options] of mockRemoveStoredProjectAccessToken.mock.calls) {
      expect(options).toMatchObject({ userToken: 'glpat-fixture00', storedCredential: null });
    }
  });

  it('reports unreadable credential rows without removing or re-querying', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: {
          '42': { token_id: 944 },
          '43': { token_id: 945 },
        },
      },
      rows: [unreadableCredentialRow('42'), validCredentialRow('43')],
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), 'glpat-fixture00')
    ).resolves.toEqual({
      revoked: 1,
      scrubbed: 0,
      retained: 1,
      unattempted: 0,
      blocking: [{ projectId: '42', reason: 'stored_credential_unreadable' }],
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockRemoveStoredProjectAccessToken).toHaveBeenCalledTimes(1);
    const [, projectId, options] = mockRemoveStoredProjectAccessToken.mock.calls[0]!;
    expect(projectId).toBe('43');
    expect(options).toHaveProperty('storedCredential');
    expect((options as { storedCredential: unknown }).storedCredential).not.toBeNull();
  });

  it('reloads credential state on retry instead of using a stale snapshot', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: { '42': { token_id: 944 } },
      },
      rows: [validCredentialRow('42')],
    });
    mockRemoveStoredProjectAccessToken
      .mockImplementationOnce(async () => {
        credentialRows = [];
        return { outcome: 'retained', retryable: true, reason: 'provider_unconfirmed' };
      })
      .mockResolvedValueOnce({ outcome: 'removed' });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), 'glpat-fixture00')
    ).resolves.toEqual({
      revoked: 1,
      scrubbed: 0,
      retained: 0,
      unattempted: 0,
      blocking: [],
    });

    expect(mockSelect).toHaveBeenCalledTimes(2);
    expect(mockRemoveStoredProjectAccessToken).toHaveBeenCalledTimes(2);
    const [, , retryOptions] = mockRemoveStoredProjectAccessToken.mock.calls[1]!;
    expect((retryOptions as { storedCredential: unknown }).storedCredential).toBeNull();
  });

  it('attempts no projects when the signal is already aborted', async () => {
    setup({
      metadata: {
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: {
          '42': { token_id: 944 },
          '43': { token_id: 945 },
        },
      },
    });

    await expect(
      settleStoredProjectTokens(createIntegration(store.metadata), 'glpat-fixture00', {
        signal: AbortSignal.abort(),
      })
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 2,
      unattempted: 2,
      blocking: [
        { projectId: '42', reason: 'not_attempted' },
        { projectId: '43', reason: 'not_attempted' },
      ],
    });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockRemoveStoredProjectAccessToken).not.toHaveBeenCalled();
  });
});
