import { describe, expect, it, beforeEach } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type { Owner } from '@/lib/integrations/core/types';
import {
  authorizeOwner,
  authorizeProject,
  classifyGitLabError,
  classifyGitLabErrorForOwner,
  classifyGitLabStatus,
  GitLabApiStatusError,
  GitLabReviewError,
  gitlabReviewErrorToTrpcError,
  type GitLabReviewOwner,
} from './gitlab-authorization';

const mockGetIntegrationForOwner = jest.fn();
const mockGetValidGitLabToken = jest.fn();

/** Await a rejection and return it typed, without a success-branch union. */
async function captureRejection(promise: Promise<unknown>): Promise<GitLabReviewError> {
  try {
    await promise;
  } catch (reason) {
    return reason as GitLabReviewError;
  }
  throw new Error('Expected the call to reject.');
}

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOwner: (owner: Owner, platform: string) =>
    mockGetIntegrationForOwner(owner, platform),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (
    integration: PlatformIntegration,
    actor: { userId: string; organizationId?: string }
  ) => mockGetValidGitLabToken(integration, actor),
}));

const SELF_MANAGED_USER: GitLabReviewOwner = { type: 'user', userId: 'user_1' };
const SELF_MANAGED_ORG: GitLabReviewOwner = {
  type: 'organization',
  organizationId: 'org_1',
  userId: 'user_1',
};

function integrationRow(overrides: {
  gitlab_instance_url?: string;
  repositories?: { id: number | string; name: string; full_name: string; private: boolean }[];
  status?: string;
}): PlatformIntegration {
  return {
    id: 'intg_1',
    platform: 'gitlab',
    integration_status: overrides.status ?? 'active',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    owned_by_user_id: 'user_1',
    owned_by_organization_id: null,
    metadata:
      overrides.gitlab_instance_url === undefined
        ? {}
        : { gitlab_instance_url: overrides.gitlab_instance_url },
    repositories: overrides.repositories ?? [
      { id: 7, name: 'repo', full_name: 'group/sub/repo', private: true },
      { id: 8, name: 'other', full_name: 'group/other', private: false },
    ],
  } as unknown as PlatformIntegration;
}

function mockActiveIntegration(integration: PlatformIntegration): void {
  mockGetIntegrationForOwner.mockResolvedValue(integration);
  mockGetValidGitLabToken.mockResolvedValue('glpat-mock-token');
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('authorizeProject — owner resolution', () => {
  it('resolves a user owner through getIntegrationForOwner with the user id', async () => {
    mockActiveIntegration(integrationRow({ gitlab_instance_url: 'https://gitlab.example.com' }));

    const access = await authorizeProject(SELF_MANAGED_USER, 'group/sub/repo');

    expect(mockGetIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'user', id: 'user_1' },
      'gitlab'
    );
    expect(mockGetValidGitLabToken).toHaveBeenCalledWith(expect.anything(), { userId: 'user_1' });
    expect(access.accessToken).toBe('glpat-mock-token');
    expect(access.instanceUrl).toBe('https://gitlab.example.com');
    expect(access.projectPath).toBe('group/sub/repo');
  });

  it('resolves an organization owner and passes the acting user to the token broker', async () => {
    mockActiveIntegration(integrationRow({ gitlab_instance_url: 'https://gitlab.example.com' }));

    await authorizeProject(SELF_MANAGED_ORG, 'group/sub/repo');

    expect(mockGetIntegrationForOwner).toHaveBeenCalledWith({ type: 'org', id: 'org_1' }, 'gitlab');
    expect(mockGetValidGitLabToken).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user_1',
      organizationId: 'org_1',
    });
  });

  it('refuses when no integration exists', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(null);

    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub/repo')).rejects.toMatchObject({
      name: 'GitLabReviewError',
      kind: 'not_found',
      retryable: false,
    });
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
  });

  it('refuses a non-active integration as a reconnect, not a missing one', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(
      integrationRow({ gitlab_instance_url: 'https://gitlab.example.com', status: 'suspended' })
    );

    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub/repo')).rejects.toMatchObject({
      name: 'GitLabReviewError',
      kind: 'reconnect',
    });
  });

  it('refuses an auth-invalid integration as a reconnect', async () => {
    mockGetIntegrationForOwner.mockResolvedValue({
      ...integrationRow({ gitlab_instance_url: 'https://gitlab.example.com' }),
      auth_invalid_at: new Date().toISOString(),
    });

    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub/repo')).rejects.toMatchObject({
      name: 'GitLabReviewError',
      kind: 'reconnect',
    });
  });
});

describe('authorizeProject — instance derivation', () => {
  it('derives the instance URL from metadata only', async () => {
    mockActiveIntegration(integrationRow({ gitlab_instance_url: 'https://gitlab.acme.dev/' }));

    const access = await authorizeProject(SELF_MANAGED_USER, 'group/sub/repo');

    expect(access.instanceUrl).toBe('https://gitlab.acme.dev');
  });

  it('defaults to gitlab.com when metadata has no instance URL', async () => {
    mockActiveIntegration(integrationRow({}));

    const access = await authorizeProject(SELF_MANAGED_USER, 'group/sub/repo');

    expect(access.instanceUrl).toBe('https://gitlab.com');
  });

  it('refuses a mismatched instance hint as not_found without resolving a token', async () => {
    mockActiveIntegration(integrationRow({}));

    const error = await captureRejection(
      authorizeProject(SELF_MANAGED_USER, 'group/sub/repo', 'https://gitlab.acme.dev')
    );

    expect(error).toBeInstanceOf(GitLabReviewError);
    expect(error.kind).toBe('not_found');
    expect(error.retryable).toBe(false);
    // The refusal never re-targets: no token is fetched, and the message
    // leaks neither the hint nor the connected host.
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(error.message).not.toContain('acme.dev');
    expect(error.message).not.toContain('gitlab.com');
  });

  it('accepts a hint whose origin matches the connected instance', async () => {
    mockActiveIntegration(integrationRow({ gitlab_instance_url: 'https://gitlab.example.com' }));

    const access = await authorizeProject(
      SELF_MANAGED_USER,
      'group/sub/repo',
      'https://GitLab.example.com/some/other/path'
    );

    expect(access.instanceUrl).toBe('https://gitlab.example.com');
  });
});

describe('authorizeProject — repository matching', () => {
  it('matches a nested project path case-insensitively end-to-end', async () => {
    mockActiveIntegration(integrationRow({}));

    const access = await authorizeProject(SELF_MANAGED_USER, 'GROUP/Sub/REPO');

    expect(access.projectPath).toBe('group/sub/repo');
    // The resolved identity travels with the credentials so a caller can
    // record which connection and repository an action belongs to.
    expect(access).toMatchObject({ integrationId: 'intg_1', repositoryId: 7 });
  });

  it('refuses a prefix or suffix of a nested path (exact full path only)', async () => {
    mockActiveIntegration(integrationRow({}));

    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub')).rejects.toMatchObject({
      kind: 'not_found',
    });
    await expect(authorizeProject(SELF_MANAGED_USER, 'sub/repo')).rejects.toMatchObject({
      kind: 'not_found',
    });
  });

  it('refuses a project that is not among the integration repositories', async () => {
    mockActiveIntegration(integrationRow({}));

    await expect(authorizeProject(SELF_MANAGED_USER, 'other/team/repo')).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
  });

  it('refuses when the cached repository list is empty', async () => {
    mockActiveIntegration(integrationRow({ repositories: [] }));

    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub/repo')).rejects.toMatchObject({
      kind: 'not_found',
    });
  });
});

describe('authorizeOwner', () => {
  it('returns token, server-derived instance and the cached repository scope', async () => {
    mockActiveIntegration(integrationRow({ gitlab_instance_url: 'https://gitlab.example.com' }));

    const access = await authorizeOwner(SELF_MANAGED_USER);

    expect(access.accessToken).toBe('glpat-mock-token');
    expect(access.instanceUrl).toBe('https://gitlab.example.com');
    // The owner-level read has no project to match, so it carries the whole
    // catalogue its callers intersect their rows with.
    expect(access.repositoryFullNames).toEqual(['group/sub/repo', 'group/other']);
  });

  it('reports an empty scope rather than widening when the catalogue cannot be read', async () => {
    mockActiveIntegration(
      integrationRow({
        repositories: [
          { id: 'string-id', name: 'repo', full_name: 'group/sub/repo', private: true },
        ],
      })
    );

    const access = await authorizeOwner(SELF_MANAGED_USER);

    // Unreadable ids are the same fail-closed case authorizeProject treats as
    // "no repository": an owner-level read must not fall back to the whole
    // instance.
    expect(access.repositoryFullNames).toEqual([]);
  });

  it('applies the same instance-hint guard', async () => {
    mockActiveIntegration(integrationRow({ gitlab_instance_url: 'https://gitlab.example.com' }));

    await expect(authorizeOwner(SELF_MANAGED_USER, 'https://gitlab.com')).rejects.toMatchObject({
      kind: 'not_found',
    });
  });
});

describe('credential failures are classified', () => {
  it('maps a refused credential to the non-retryable reconnect state', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(integrationRow({}));
    mockGetValidGitLabToken.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'reconnect' })
    );

    // The broker refused the stored credential: the connection must be
    // re-established, and that is not the reader's permission.
    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub/repo')).rejects.toMatchObject({
      kind: 'reconnect',
      retryable: false,
    });
    await expect(authorizeOwner(SELF_MANAGED_ORG)).rejects.toMatchObject({
      kind: 'reconnect',
      retryable: false,
    });
  });

  it('maps a temporarily unavailable broker to retryable', async () => {
    mockGetIntegrationForOwner.mockResolvedValue(integrationRow({}));
    mockGetValidGitLabToken.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'later' })
    );

    await expect(authorizeProject(SELF_MANAGED_USER, 'group/sub/repo')).rejects.toMatchObject({
      kind: 'retryable',
      retryable: true,
    });
  });
});

describe('classifyGitLabStatus / classifyGitLabError', () => {
  it('classifies 404, 401, 403, and 409 as non-retryable kinds', () => {
    expect(classifyGitLabStatus(404).kind).toBe('not_found');
    // A refused credential is the connection's, never the reader's permission.
    expect(classifyGitLabStatus(401).kind).toBe('reconnect');
    expect(classifyGitLabStatus(403).kind).toBe('forbidden');
    expect(classifyGitLabStatus(409).kind).toBe('stale_head');
    expect(classifyGitLabStatus(409).retryable).toBe(false);
  });

  it('classifies a rejected credential (401) as reconnect, not a permission refusal', () => {
    expect(classifyGitLabStatus(401)).toMatchObject({ kind: 'reconnect', retryable: false });
  });

  it('classifies 5xx and 429 as retryable', () => {
    expect(classifyGitLabStatus(502)).toMatchObject({
      kind: 'retryable',
      retryable: true,
      providerStatus: 502,
    });
    expect(classifyGitLabStatus(429)).toMatchObject({
      kind: 'retryable',
      retryable: true,
      providerStatus: 429,
    });
    expect(classifyGitLabStatus(400)).toMatchObject({
      kind: 'bad_request',
      providerStatus: 400,
    });
    expect(classifyGitLabStatus(405).kind).toBe('bad_request');
    expect(classifyGitLabStatus(422).kind).toBe('bad_request');
    expect(classifyGitLabStatus(418)).toMatchObject({
      kind: 'retryable',
      providerStatus: 418,
      message: 'GitLab returned an unexpected error.',
    });
  });

  it('maps broker TRPC codes through the shared classification without providerStatus', () => {
    expect(classifyGitLabError(new TRPCError({ code: 'NOT_FOUND' }))).toMatchObject({
      kind: 'not_found',
      providerStatus: null,
      message: 'GitLab integration not found.',
    });
    expect(classifyGitLabError(new TRPCError({ code: 'UNAUTHORIZED' }))).toMatchObject({
      kind: 'reconnect',
      retryable: false,
      providerStatus: null,
    });
    expect(classifyGitLabError(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }))).toMatchObject({
      kind: 'retryable',
      providerStatus: null,
      message: 'GitLab credentials are temporarily unavailable.',
    });
    expect(classifyGitLabError(new TRPCError({ code: 'BAD_REQUEST' }))).toMatchObject({
      kind: 'retryable',
      providerStatus: null,
      message: 'Could not resolve your GitLab credentials.',
    });
  });

  it('extracts the status from adapter error message tails', () => {
    const classified = classifyGitLabError(new Error('GitLab MR fetch failed: 404'));
    expect(classified.kind).toBe('not_found');
  });

  it('never echoes provider bodies into the classified message', () => {
    const leaked = new GitLabApiStatusError(
      403,
      'GitLab PUT request failed: 403 {"message":"token glpat-secret for https://gitlab.acme.dev denied"}'
    );
    const classified = classifyGitLabError(leaked);
    expect(classified.kind).toBe('forbidden');
    expect(classified.message).not.toContain('glpat-secret');
    expect(classified.message).not.toContain('acme.dev');
  });

  it('classifies network failures as retryable without a provider status', () => {
    expect(classifyGitLabError(new TypeError('fetch failed'))).toMatchObject({
      kind: 'retryable',
      retryable: true,
      providerStatus: null,
    });
  });
});

// The token belongs to the connection. For an organization integration it is
// the organization's credential, so a provider refusal of it says nothing
// about the member's own GitLab role.
describe('classifyGitLabErrorForOwner', () => {
  it('classifies an organization connection 403 as a non-retryable reconnect', () => {
    const error = classifyGitLabErrorForOwner(
      new Error('GitLab MR fetch failed: 403'),
      SELF_MANAGED_ORG
    );

    expect(error.kind).toBe('reconnect');
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/reconnect/i);
  });

  it('keeps a personal connection 403 as the caller GitLab role refusal', () => {
    const error = classifyGitLabErrorForOwner(
      new Error('GitLab MR fetch failed: 403'),
      SELF_MANAGED_USER
    );

    expect(error.kind).toBe('forbidden');
    expect(error.retryable).toBe(false);
  });

  it('classifies a refused credential as a reconnect for either owner', () => {
    const statusError = new GitLabApiStatusError(401, 'GitLab GET request failed: 401');

    expect(classifyGitLabErrorForOwner(statusError, SELF_MANAGED_USER).kind).toBe('reconnect');
    expect(classifyGitLabErrorForOwner(statusError, SELF_MANAGED_ORG).kind).toBe('reconnect');
  });

  it('leaves the other kinds unchanged for an organization', () => {
    expect(
      classifyGitLabErrorForOwner(new Error('GitLab MR fetch failed: 404'), SELF_MANAGED_ORG).kind
    ).toBe('not_found');
    expect(
      classifyGitLabErrorForOwner(new Error('GitLab MR fetch failed: 409'), SELF_MANAGED_ORG).kind
    ).toBe('stale_head');
    expect(classifyGitLabErrorForOwner(new TypeError('fetch failed'), SELF_MANAGED_ORG).kind).toBe(
      'retryable'
    );
  });
});

describe('gitlabReviewErrorToTrpcError', () => {
  it.each([
    ['not_found', 'NOT_FOUND'],
    ['forbidden', 'FORBIDDEN'],
    ['reconnect', 'PRECONDITION_FAILED'],
    ['stale_head', 'CONFLICT'],
    ['bad_request', 'BAD_REQUEST'],
    ['retryable', 'BAD_GATEWAY'],
  ] as const)('maps the %s kind to %s', (kind, code) => {
    const mapped = gitlabReviewErrorToTrpcError(
      new GitLabReviewError(kind, 'fixed copy'),
      SELF_MANAGED_USER
    );

    expect(mapped.code).toBe(code);
    expect(mapped.message).toBe('fixed copy');
  });

  it('classifies before mapping, so an organization 403 is a reconnect', () => {
    const refusal = new GitLabReviewError('forbidden', 'denied', 403);

    expect(gitlabReviewErrorToTrpcError(refusal, SELF_MANAGED_ORG).code).toBe(
      'PRECONDITION_FAILED'
    );
    expect(gitlabReviewErrorToTrpcError(refusal, SELF_MANAGED_USER).code).toBe('FORBIDDEN');
  });

  it('passes an intentional tRPC refusal through unchanged', () => {
    const refusal = new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Draft merge requests are skipped.',
    });

    expect(gitlabReviewErrorToTrpcError(refusal, SELF_MANAGED_USER)).toBe(refusal);
  });
});
