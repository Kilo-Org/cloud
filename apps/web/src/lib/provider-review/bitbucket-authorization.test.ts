import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import {
  authorizeRepository,
  authorizeWorkspace,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  classifyBitbucketError,
  classifyBitbucketStatus,
  fetchBitbucketWorkspaceAccessToken,
  BitbucketApiStatusError,
  BitbucketReviewError,
  type BitbucketReviewOwner,
} from './bitbucket-authorization';

const mockLoadAuthorizationSnapshot = jest.fn();

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => ({
  loadBitbucketWorkspaceAuthorizationSnapshot: (input: unknown) =>
    mockLoadAuthorizationSnapshot(input),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  GIT_TOKEN_SERVICE_API_URL: 'https://token-service.example.com',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateInternalServiceToken: jest.fn(async () => 'svc-mock-token'),
  TOKEN_EXPIRY: { fiveMinutes: 300 },
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: () => {},
  warnExceptInTest: () => {},
}));

const mockMintGitForgeToken = jest.fn();
const mockFallbackEnabled = { value: true };
const mockLogFallback = jest.fn();
jest.mock('@/lib/integrations/platforms/git-forge-grants', () => ({
  mintGitForgeToken: (input: unknown) => mockMintGitForgeToken(input),
  isUnenrolledGitForgeFallbackEnabled: () => mockFallbackEnabled.value,
  logUnenrolledGitForgeFallback: (...args: unknown[]) => mockLogFallback(...args),
  hasForgeGrantMetadataKey: (metadata: unknown, key: string) =>
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    Object.hasOwn(metadata, key),
}));

let mockIntegrationRows: unknown[] = [];
let mockDbSelectCalls = 0;
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const chain = {
    select: () => {
      mockDbSelectCalls += 1;
      return chain;
    },
    from: () => chain,
    where: () => chain,
    limit: async () => mockIntegrationRows,
  };
  return { db: chain };
});

const mockGitTokenServiceAuth = jest.fn();
jest.mock('@/lib/integrations/platforms/git-token-service-auth', () => ({
  gitTokenServiceAuth: (...args: unknown[]) => {
    mockGitTokenServiceAuth(...args);
    // The wire suites prove the real sender assembly; here the caller token only has to show
    // whether a UTS bearer rode beside it.
    return Promise.resolve(
      args[4] === undefined
        ? { headers: { Authorization: 'Bearer pinned-caller-token' }, redirect: 'error' }
        : { headers: { 'x-test-uts': args[4] }, redirect: 'error' }
    );
  },
}));

const ORG_OWNER: BitbucketReviewOwner = {
  type: 'organization',
  organizationId: 'org_1',
  userId: 'user_1',
};
const USER_OWNER: BitbucketReviewOwner = { type: 'user', userId: 'user_1' };

const WORKSPACE = { uuid: '12345678-1234-1234-1234-123456789012', slug: 'acme' };

const WORKSPACE_GRANT_ID = '7d4a0f8e-2c3b-4f6a-9b1d-5e8c7a6b4d21';

function grantedRow(overrides: Record<string, unknown> = {}) {
  return {
    metadata: { displayName: 'Acme', workflowGrantId: WORKSPACE_GRANT_ID },
    parsedMetadata: { displayName: 'Acme', workflowGrantId: WORKSPACE_GRANT_ID },
    createdByUserId: 'user_1',
    member: true,
    integrationEligible: true,
    ...overrides,
  };
}

function connectedSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    status: 'connected',
    integrationId: 'intg_1',
    workspace: { ...WORKSPACE },
    repositories: cacheAvailable(),
    grantRow: grantedRow(),
    ...overrides,
  };
}

function cacheAvailable() {
  return {
    status: 'available',
    repositories: [
      {
        id: '87654321-4321-4321-4321-210987654321',
        workspaceUuid: WORKSPACE.uuid,
        name: 'repo',
        fullName: 'acme/repo',
        private: true,
        defaultBranch: 'main',
      },
      {
        id: '11111111-2222-3333-4444-555555555555',
        workspaceUuid: WORKSPACE.uuid,
        name: 'other',
        fullName: 'acme/other',
        private: false,
      },
    ],
    syncedAt: '2026-09-06T00:00:00.000Z',
  };
}

let fetchMock: jest.Mock;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Await a rejection and return it typed, without a success-branch union. */
async function captureRejection(promise: Promise<unknown>): Promise<BitbucketReviewError> {
  try {
    await promise;
  } catch (reason) {
    return reason as BitbucketReviewError;
  }
  throw new Error('Expected the call to reject.');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDbSelectCalls = 0;
  mockIntegrationRows = [
    {
      metadata: { displayName: 'Acme', workflowGrantId: WORKSPACE_GRANT_ID },
      createdByUserId: 'user_1',
      member: true,
    },
  ];
  mockFallbackEnabled.value = true;
  mockMintGitForgeToken.mockResolvedValue({ kind: 'ok', token: 'uts-workflow-token' });
  mockLoadAuthorizationSnapshot.mockResolvedValue(connectedSnapshot());
  fetchMock = jest.fn();
  fetchMock.mockImplementation(async () =>
    jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE })
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('organization-only ownership', () => {
  it('refuses a user owner with a clear not-found naming the organization context', async () => {
    const error = await captureRejection(authorizeWorkspace(USER_OWNER));

    expect(error).toBeInstanceOf(BitbucketReviewError);
    expect(error.kind).toBe('not_found');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('organization');
    expect(mockLoadAuthorizationSnapshot).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a user owner on authorizeRepository before any identity work', async () => {
    const error = await captureRejection(authorizeRepository(USER_OWNER, 'acme', 'repo'));

    expect(error.kind).toBe('not_found');
    expect(mockLoadAuthorizationSnapshot).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('authorizeWorkspace', () => {
  it('resolves the org integration identity, its repository set, and the released token', async () => {
    const access = await authorizeWorkspace(ORG_OWNER);

    expect(access.accessToken).toBe('at-mock-token');
    expect(access.workspace).toEqual(WORKSPACE);
    expect(access.repositories).toEqual([
      {
        uuid: '87654321-4321-4321-4321-210987654321',
        slug: 'repo',
        fullName: 'acme/repo',
      },
      {
        uuid: '11111111-2222-3333-4444-555555555555',
        slug: 'other',
        fullName: 'acme/other',
      },
    ]);
    expect(mockLoadAuthorizationSnapshot).toHaveBeenCalledTimes(1);
    expect(mockLoadAuthorizationSnapshot).toHaveBeenCalledWith({
      organizationId: 'org_1',
      userId: 'user_1',
    });
    expect(mockDbSelectCalls).toBe(0);
  });

  it('reads the repository set before releasing the token', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({ repositories: { status: 'insufficient_permissions' } })
    );

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({
      kind: 'reconnect',
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['not_connected', 'not_found', false],
    ['reconnect_required', 'reconnect', false],
    ['invalid_request', 'bad_request', false],
    ['temporarily_unavailable', 'retryable', true],
  ] as const)('maps the %s repository set state to %s', async (status, kind, retryable) => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({ repositories: { status } })
    );

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({ kind, retryable });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a missing connection to non-retryable not_found', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue({
      status: 'not_connected',
      integrationId: null,
      workspace: null,
      repositories: null,
      grantRow: null,
    });

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({
      kind: 'not_found',
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a degraded connection to a non-retryable reconnect', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue({
      status: 'reconnect_required',
      integrationId: 'intg_1',
      workspace: null,
      repositories: null,
      grantRow: grantedRow(),
    });

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({
      kind: 'reconnect',
      retryable: false,
    });
  });
});

describe('fetchBitbucketWorkspaceAccessToken — release contract', () => {
  const releaseInput = {
    userId: 'user_1',
    organizationId: 'org_1',
    integrationId: 'intg_1',
    expectedWorkspace: WORKSPACE,
  };

  it('releases with a UTS workflow proof and no legacy authorization', async () => {
    await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://token-service.example.com/internal/bitbucket/workspace-access-token');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBeUndefined();
    expect(init.headers['x-test-uts']).toBe('uts-workflow-token');
    expect(JSON.parse(init.body)).toEqual({
      integrationId: 'intg_1',
      workspaceUuid: WORKSPACE.uuid,
      workspaceSlug: WORKSPACE.slug,
    });
  });

  it('degrades a transport failure to retryable temporarily_unavailable', async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });

    const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(result.status).toBe('temporarily_unavailable');
  });

  it('degrades a non-JSON release response to temporarily_unavailable', async () => {
    fetchMock.mockImplementation(
      async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })
    );

    const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(result.status).toBe('temporarily_unavailable');
  });

  it('enforces the byte cap while streaming a chunked release body', async () => {
    // A chunked response carries no Content-Length, so the header guard cannot
    // fire: the cap must be counted per chunk and the reader cancelled on
    // breach, instead of buffering the whole body before the size check.
    const chunkSize = 4096;
    const chunk = new Uint8Array(chunkSize).fill(0x20);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 64) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    fetchMock.mockImplementation(
      async () =>
        new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } })
    );

    const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(result.status).toBe('temporarily_unavailable');
    // 16 KiB cap at 4 KiB per chunk trips on the fifth chunk; buffering the
    // whole 256 KiB body would pull all 64.
    expect(pulled).toBeLessThanOrEqual(6);
  });

  it('degrades a non-2xx release response to temporarily_unavailable', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'unauthorized' }, 401));

    const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(result.status).toBe('temporarily_unavailable');
  });

  it('refuses a released token whose workspace echo does not match the request', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        status: 'available',
        token: 'at-mock-token',
        workspace: { uuid: '99999999-9999-9999-9999-999999999999', slug: 'other' },
      })
    );

    const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(result.status).toBe('reconnect_required');
  });

  it('passes a structured not_connected through to the caller', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ status: 'not_connected' }));

    const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

    expect(result.status).toBe('not_connected');
  });

  it('exposes the operation-specific audience for the release endpoint', () => {
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE).toBe(
      'git-token-service:bitbucket-workspace-access-token'
    );
  });

  describe('UTS workflow grant release', () => {
    const grantId = WORKSPACE_GRANT_ID;

    it('mints one token from the stored grant for its connecting member', async () => {
      const result = await fetchBitbucketWorkspaceAccessToken(releaseInput);

      expect(result.status).toBe('available');
      expect(mockMintGitForgeToken).toHaveBeenCalledTimes(1);
      expect(mockMintGitForgeToken).toHaveBeenCalledWith({
        grantId,
        scope: 'git-token-service:bitbucket.workspace-access-token',
        userId: releaseInput.userId,
        org: 'org_1',
        destination: 'https://token-service.example.com',
      });
      expect(mockGitTokenServiceAuth).toHaveBeenCalledWith(
        '/internal/bitbucket/workspace-access-token',
        releaseInput.userId,
        'org_1',
        expect.any(String),
        'uts-workflow-token',
        { unenrolledFallback: false }
      );
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
    });

    it.each([
      ['no integration row', [], undefined, 'reconnect_required'],
      [
        'a malformed binding',
        [
          {
            metadata: { displayName: 'Acme', workflowGrantId: 'not-a-grant' },
            createdByUserId: 'user_1',
          },
        ],
        undefined,
        'reconnect_required',
      ],
      ['a refused mint', undefined, { kind: 'refused' }, 'reconnect_required'],
      ['an unavailable mint', undefined, { kind: 'unavailable' }, 'temporarily_unavailable'],
    ] as const)('ends at %s without a legacy release', async (_, rows, mint, status) => {
      if (rows !== undefined) mockIntegrationRows = [...rows];
      if (mint !== undefined) mockMintGitForgeToken.mockResolvedValue(mint);

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toEqual({ status });
      expect(mockGitTokenServiceAuth).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('releases an unenrolled workspace through the prefixed fallback path', async () => {
      // Any member of the owning organization reaches a connection that never enrolled.
      mockIntegrationRows = [
        { metadata: { displayName: 'Acme' }, createdByUserId: 'someone-else' },
      ];

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toMatchObject({
        status: 'available',
      });
      expect(mockMintGitForgeToken).not.toHaveBeenCalled();
      expect(mockLogFallback).toHaveBeenCalledWith({
        platform: 'bitbucket_workspace',
        resourceId: 'intg_1',
      });
      expect(mockGitTokenServiceAuth).toHaveBeenCalledWith(
        '/internal/bitbucket/workspace-access-token',
        'user_1',
        'org_1',
        expect.any(String),
        undefined,
        { unenrolledFallback: true }
      );
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://token-service.example.com/internal/unenrolled/bitbucket/workspace-access-token'
      );
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer pinned-caller-token');
      expect(fetchMock.mock.calls[0][1].headers['x-test-uts']).toBeUndefined();
    });

    it('maps an older worker’s 404 on the fallback route to temporary unavailability', async () => {
      mockIntegrationRows = [
        { metadata: { displayName: 'Acme' }, createdByUserId: 'someone-else' },
      ];
      fetchMock.mockImplementation(async () => new Response(null, { status: 404 }));

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toEqual({
        status: 'temporarily_unavailable',
      });
    });

    it('refuses an unenrolled workspace when the fallback switch is off', async () => {
      mockIntegrationRows = [{ metadata: { displayName: 'Acme' }, createdByUserId: 'user_1' }];
      mockFallbackEnabled.value = false;

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toEqual({
        status: 'reconnect_required',
      });
      expect(mockMintGitForgeToken).not.toHaveBeenCalled();
      expect(mockGitTokenServiceAuth).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockLogFallback).not.toHaveBeenCalled();
    });

    it.each([
      ['non-object metadata', 'not-a-metadata-object'],
      ['array metadata', [{ displayName: 'Acme' }]],
      ['a null grant tombstone', { displayName: 'Acme', workflowGrantId: null }],
      ['a subject-only partial binding', { displayName: 'Acme', workflowGrantSubjectId: 'user_1' }],
    ])('refuses %s instead of falling back', async (_, metadata) => {
      mockIntegrationRows = [{ metadata, createdByUserId: 'user_1' }];

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toEqual({
        status: 'reconnect_required',
      });
      expect(mockMintGitForgeToken).not.toHaveBeenCalled();
      expect(mockGitTokenServiceAuth).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockLogFallback).not.toHaveBeenCalled();
    });

    it('releases a bound workspace for a non-creator member as the connector subject', async () => {
      mockIntegrationRows = [
        {
          metadata: { displayName: 'Acme', workflowGrantId: WORKSPACE_GRANT_ID },
          createdByUserId: 'connector-user',
          member: true,
        },
      ];

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toMatchObject({
        status: 'available',
      });
      expect(mockMintGitForgeToken).toHaveBeenCalledWith(
        expect.objectContaining({ grantId, userId: 'connector-user', org: 'org_1' })
      );
      expect(mockGitTokenServiceAuth).toHaveBeenCalledWith(
        '/internal/bitbucket/workspace-access-token',
        'connector-user',
        'org_1',
        expect.any(String),
        'uts-workflow-token',
        { unenrolledFallback: false }
      );
    });

    it('refuses a bound workspace for a caller outside the organization', async () => {
      mockIntegrationRows = [
        {
          metadata: {
            displayName: 'Acme',
            workflowGrantId: WORKSPACE_GRANT_ID,
            workflowGrantSubjectId: 'subject_2',
          },
          createdByUserId: 'connector-user',
          member: false,
        },
      ];

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toEqual({
        status: 'reconnect_required',
      });
      expect(mockMintGitForgeToken).not.toHaveBeenCalled();
      expect(mockGitTokenServiceAuth).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('releases a bound workspace for a manager who recorded the consent subject', async () => {
      mockIntegrationRows = [
        {
          metadata: {
            displayName: 'Acme',
            workflowGrantId: WORKSPACE_GRANT_ID,
            workflowGrantSubjectId: 'user_1',
          },
          createdByUserId: 'someone-else',
          member: true,
        },
      ];

      await expect(fetchBitbucketWorkspaceAccessToken(releaseInput)).resolves.toMatchObject({
        status: 'available',
      });
      expect(mockMintGitForgeToken).toHaveBeenCalledWith(
        expect.objectContaining({ grantId, userId: 'user_1', org: 'org_1' })
      );
      expect(fetchMock.mock.calls[0][1].headers['x-test-uts']).toBe('uts-workflow-token');
    });
  });
});

describe('authorizeRepository — identity resolution', () => {
  it('resolves workspace and repository identity from the integration cache', async () => {
    const access = await authorizeRepository(ORG_OWNER, 'acme', 'repo');

    expect(access.workspace).toEqual(WORKSPACE);
    expect(access.repository).toMatchObject({
      uuid: '87654321-4321-4321-4321-210987654321',
      slug: 'repo',
      fullName: 'acme/repo',
    });
    expect(access.accessToken).toBe('at-mock-token');
    expect(mockLoadAuthorizationSnapshot).toHaveBeenCalledTimes(1);
    expect(mockLoadAuthorizationSnapshot).toHaveBeenCalledWith({
      organizationId: 'org_1',
      userId: 'user_1',
      expectedWorkspaceSlug: 'acme',
    });
    expect(mockDbSelectCalls).toBe(0);
  });

  it('matches the requested repository case-insensitively and returns the canonical slug', async () => {
    const access = await authorizeRepository(ORG_OWNER, 'ACME', 'Repo');

    expect(access.repository.slug).toBe('repo');
    expect(access.repository.fullName).toBe('acme/repo');
  });

  it('releases the token only after the repository identity resolves', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(connectedSnapshot());

    await expect(authorizeRepository(ORG_OWNER, 'acme', 'missing')).rejects.toMatchObject({
      kind: 'not_found',
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a repository outside the connected workspace as not_found', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(connectedSnapshot({ repositories: null }));

    await expect(authorizeRepository(ORG_OWNER, 'other-workspace', 'repo')).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mockLoadAuthorizationSnapshot).toHaveBeenCalledWith({
      organizationId: 'org_1',
      userId: 'user_1',
      expectedWorkspaceSlug: 'other-workspace',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a repository slug carrying a path segment', async () => {
    await expect(authorizeRepository(ORG_OWNER, 'acme', 'repo/pull')).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mockLoadAuthorizationSnapshot).not.toHaveBeenCalled();
  });

  it('maps an insufficient-permission repository cache to a non-retryable reconnect', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({ repositories: { status: 'insufficient_permissions' } })
    );

    const error = await captureRejection(authorizeRepository(ORG_OWNER, 'acme', 'repo'));

    expect(error).toBeInstanceOf(BitbucketReviewError);
    expect(error.kind).toBe('reconnect');
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/reconnect/i);
    expect(error.message).toMatch(/scope/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps an unavailable repository cache to retryable', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({ repositories: { status: 'temporarily_unavailable' } })
    );

    await expect(authorizeRepository(ORG_OWNER, 'acme', 'repo')).rejects.toMatchObject({
      kind: 'retryable',
      retryable: true,
    });
  });

  it('refuses a preloaded bound grant for a caller outside the organization', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({ grantRow: grantedRow({ member: false }) })
    );

    await expect(authorizeRepository(ORG_OWNER, 'acme', 'repo')).rejects.toMatchObject({
      kind: 'reconnect',
      retryable: false,
    });
    expect(mockMintGitForgeToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not log or release an unenrolled fallback before repository authorization succeeds', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({
        grantRow: grantedRow({
          metadata: { displayName: 'Acme' },
          parsedMetadata: { displayName: 'Acme' },
        }),
      })
    );

    await expect(authorizeRepository(ORG_OWNER, 'acme', 'missing')).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mockLogFallback).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops scanning the repository cache at the matching repository', async () => {
    const poisonRepository = {
      id: '11111111-2222-3333-4444-555555555555',
      workspaceUuid: WORKSPACE.uuid,
      name: 'other',
      get fullName(): string {
        throw new Error('repository list was mapped past the match');
      },
      private: false,
    };
    mockLoadAuthorizationSnapshot.mockResolvedValue(
      connectedSnapshot({
        repositories: {
          status: 'available',
          repositories: [
            {
              id: '87654321-4321-4321-4321-210987654321',
              workspaceUuid: WORKSPACE.uuid,
              name: 'repo',
              fullName: 'acme/repo',
              private: true,
            },
            poisonRepository,
          ],
          syncedAt: '2026-09-06T00:00:00.000Z',
        },
      })
    );

    const access = await authorizeRepository(ORG_OWNER, 'acme', 'repo');
    expect(access.repository.fullName).toBe('acme/repo');
  });
});

describe('credential failure classification', () => {
  it('maps release failures onto the mobile error states', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ status: 'not_connected' }));

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({
      kind: 'not_found',
    });

    fetchMock.mockImplementation(async () => jsonResponse({ status: 'invalid_request' }));

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({
      kind: 'bad_request',
    });

    fetchMock.mockImplementation(async () => jsonResponse({ status: 'temporarily_unavailable' }));

    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({
      kind: 'retryable',
      retryable: true,
    });
  });

  it('classifies provider statuses onto non-retryable and retryable kinds', () => {
    expect(classifyBitbucketStatus(404).kind).toBe('not_found');
    expect(classifyBitbucketStatus(401)).toMatchObject({ kind: 'reconnect', retryable: false });
    expect(classifyBitbucketStatus(403).kind).toBe('forbidden');
    expect(classifyBitbucketStatus(409).kind).toBe('stale_head');
    expect(classifyBitbucketStatus(409).retryable).toBe(false);
    expect(classifyBitbucketStatus(502).retryable).toBe(true);
    expect(classifyBitbucketStatus(429).kind).toBe('retryable');
  });

  it('extracts the status from transport error message tails', () => {
    const classified = classifyBitbucketError(new Error('Bitbucket GET request failed: 404'));
    expect(classified.kind).toBe('not_found');
  });

  it('never echoes provider bodies into the classified message', () => {
    const leaked = new BitbucketApiStatusError(
      403,
      'Bitbucket POST request failed: 403 {"error":"token at-secret for workspace acme denied"}'
    );
    const classified = classifyBitbucketError(leaked);
    expect(classified.kind).toBe('forbidden');
    expect(classified.message).not.toContain('at-secret');
  });

  it('classifies network failures as retryable', () => {
    expect(classifyBitbucketError(new TypeError('fetch failed')).retryable).toBe(true);
  });

  it('maps broker TRPC errors onto the review error kinds', async () => {
    mockLoadAuthorizationSnapshot.mockResolvedValue(connectedSnapshot());
    fetchMock.mockImplementation(async () => {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
    });

    // The release client itself degrades to temporarily_unavailable, which the
    // workspace layer maps to a retryable review error.
    await expect(authorizeWorkspace(ORG_OWNER)).rejects.toMatchObject({ kind: 'retryable' });
  });
});
