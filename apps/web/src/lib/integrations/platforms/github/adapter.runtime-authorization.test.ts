const mockAuthorize = jest.fn();
const mockAuth = jest.fn();
const mockPermission = jest.fn();
const mockRepository = jest.fn();
const mockIssueCreateComment = jest.fn();
const mockIssueUpdateComment = jest.fn();
const mockListComments = jest.fn();
const mockReactionCreateForIssue = jest.fn();
const mockChecksCreate = jest.fn();
const mockChecksUpdate = jest.fn();
const mockGetComment = jest.fn();
const mockPullsGet = jest.fn();

jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn(() => mockAuth) }));
jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn(() => ({
    repos: { getCollaboratorPermissionLevel: mockPermission, get: mockRepository },
    issues: {
      createComment: mockIssueCreateComment,
      updateComment: mockIssueUpdateComment,
      listComments: mockListComments,
      getComment: mockGetComment,
    },
    reactions: { createForIssue: mockReactionCreateForIssue },
    checks: { create: mockChecksCreate, update: mockChecksUpdate },
    pulls: { get: mockPullsGet },
    rest: { issues: { getComment: mockGetComment } },
  })),
}));
jest.mock('./app-selector', () => ({ getGitHubAppCredentials: jest.fn() }));
jest.mock('../../github/runtime-authorization', () => ({
  GitHubRuntimeAuthorizationError: class GitHubRuntimeAuthorizationError extends Error {},
  assertGitHubInstallationRuntimeAuthorized: (...args: unknown[]) => mockAuthorize(...args),
}));

import { getGitHubAppCredentials } from './app-selector';
import {
  addReactionToPR,
  createCheckRun,
  createGitHubInstallationClientScope,
  createPRComment,
  fetchPullRequestByNumber,
  findKiloReviewComment,
  generateGitHubInstallationToken,
  generateGitHubRepositoryInstallationToken,
  getCollaboratorPermissionLevel,
  GitHubCredentialRejectionError,
  GitHubRateLimitError,
  hasPRCommentWithMarker,
  readKiloReviewCommentIfFresh,
  updateCheckRun,
  updateKiloReviewComment,
  verifyGitHubInstallationRepository,
} from './adapter';
import { GitHubRuntimeAuthorizationError } from '../../github/runtime-authorization';

describe('GitHub installation authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getGitHubAppCredentials).mockResolvedValue({
      appId: '123',
      privateKey: 'private-key',
    } as never);
    mockAuth.mockResolvedValue({
      token: 'installation-token',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    mockPermission.mockResolvedValue({ data: { permission: 'write' } });
    mockIssueCreateComment.mockResolvedValue({ data: {} });
    mockIssueUpdateComment.mockResolvedValue({ data: {} });
    mockListComments.mockResolvedValue({ headers: {}, data: [] });
    mockReactionCreateForIssue.mockResolvedValue({ data: {} });
    mockChecksCreate.mockResolvedValue({ data: { id: 777 } });
    mockChecksUpdate.mockResolvedValue({ data: {} });
    mockPullsGet.mockResolvedValue({
      data: {
        number: 7,
        html_url: 'https://github.com/acme/widgets/pull/7',
        state: 'open',
        draft: false,
        merged_at: null,
        title: 'Test PR',
        head: { sha: 'sha-1', ref: 'feature', repo: { full_name: 'acme/widgets' } },
        base: { sha: 'sha-0', ref: 'main', repo: { full_name: 'acme/widgets' } },
        updated_at: '2026-01-01T00:00:00Z',
        created_at: '2026-01-01T00:00:00Z',
        mergeable: true,
        mergeable_state: 'clean',
      },
    });
    mockGetComment.mockResolvedValue({
      data: {
        id: 42,
        body: '<!-- kilo-review -->\nSummary',
        issue_url: 'https://api.github.com/repos/acme/widgets/issues/7',
        performed_via_github_app: { id: 123 },
      },
    });
  });

  it('mints one installation client per request scope across mixed GitHub operations', async () => {
    const scope = createGitHubInstallationClientScope();

    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      undefined,
      'workflow',
      scope
    );
    await createPRComment(
      'installation-1',
      'acme',
      'widgets',
      7,
      'comment',
      'standard',
      undefined,
      'workflow',
      scope
    );
    await expect(
      hasPRCommentWithMarker(
        'installation-1',
        'acme',
        'widgets',
        7,
        'marker',
        'standard',
        undefined,
        'workflow',
        scope
      )
    ).resolves.toBe(false);
    await findKiloReviewComment(
      'installation-1',
      'acme',
      'widgets',
      7,
      'standard',
      undefined,
      'workflow',
      scope
    );
    await expect(
      readKiloReviewCommentIfFresh(
        'installation-1',
        'acme',
        'widgets',
        7,
        42,
        'standard',
        undefined,
        'workflow',
        scope
      )
    ).resolves.toEqual({ commentId: 42, body: '<!-- kilo-review -->\nSummary' });
    await updateKiloReviewComment(
      'installation-1',
      'acme',
      'widgets',
      7,
      'updated',
      'standard',
      undefined,
      'workflow',
      scope
    );
    await updateCheckRun(
      'installation-1',
      'acme',
      'widgets',
      7,
      { status: 'completed', conclusion: 'success' },
      'standard',
      undefined,
      'workflow',
      scope
    );

    expect(mockAuthorize).toHaveBeenCalledTimes(1);
    expect(mockAuth).toHaveBeenCalledTimes(1);
    expect(mockReactionCreateForIssue).toHaveBeenCalledTimes(1);
    expect(mockIssueCreateComment).toHaveBeenCalledTimes(1);
    expect(mockListComments).toHaveBeenCalledTimes(2);
    expect(mockGetComment).toHaveBeenCalledTimes(1);
    expect(mockIssueUpdateComment).toHaveBeenCalledTimes(1);
    expect(mockChecksUpdate).toHaveBeenCalledTimes(1);
  });

  it('isolates cached installation clients by expectedIntegrationId and purpose within one scope', async () => {
    const scope = createGitHubInstallationClientScope();

    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      'pi_1',
      'code_review',
      scope
    );
    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      'pi_2',
      'code_review',
      scope
    );
    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      'pi_1',
      'workflow',
      scope
    );

    expect(mockAuthorize).toHaveBeenCalledTimes(3);
    expect(mockAuthorize).toHaveBeenNthCalledWith(
      1,
      'installation-1',
      'standard',
      'pi_1',
      'code_review',
      undefined
    );
    expect(mockAuthorize).toHaveBeenNthCalledWith(
      2,
      'installation-1',
      'standard',
      'pi_2',
      'code_review',
      undefined
    );
    expect(mockAuthorize).toHaveBeenNthCalledWith(
      3,
      'installation-1',
      'standard',
      'pi_1',
      'workflow',
      undefined
    );
  });

  it('forwards expectedIntegrationId and purpose from every review operation', async () => {
    const operations: Array<() => Promise<unknown>> = [
      () =>
        addReactionToPR(
          'installation-1',
          'acme',
          'widgets',
          7,
          'eyes',
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        createPRComment(
          'installation-1',
          'acme',
          'widgets',
          7,
          'comment',
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        hasPRCommentWithMarker(
          'installation-1',
          'acme',
          'widgets',
          7,
          'marker',
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        findKiloReviewComment(
          'installation-1',
          'acme',
          'widgets',
          7,
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        readKiloReviewCommentIfFresh(
          'installation-1',
          'acme',
          'widgets',
          7,
          42,
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        updateKiloReviewComment(
          'installation-1',
          'acme',
          'widgets',
          42,
          'updated',
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        createCheckRun(
          'installation-1',
          'acme',
          'widgets',
          'sha-1',
          {},
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
      () =>
        updateCheckRun(
          'installation-1',
          'acme',
          'widgets',
          7,
          { status: 'completed', conclusion: 'success' },
          'standard',
          'pi_1',
          'code_review',
          createGitHubInstallationClientScope()
        ),
    ];

    for (const operation of operations) {
      mockAuthorize.mockClear();
      mockAuth.mockClear();
      await operation();
      expect(mockAuthorize).toHaveBeenCalledWith(
        'installation-1',
        'standard',
        'pi_1',
        'code_review',
        undefined
      );
    }

    mockAuthorize.mockClear();
    mockAuth.mockClear();
    await fetchPullRequestByNumber({
      installationId: 1,
      owner: 'acme',
      repo: 'widgets',
      number: 7,
      appType: 'standard',
      expectedIntegrationId: 'pi_1',
      purpose: 'code_review',
    });
    expect(mockAuthorize).toHaveBeenCalledWith('1', 'standard', 'pi_1', 'code_review', undefined);
  });

  it('isolates cached installation clients by installationId and appType within one scope', async () => {
    const scope = createGitHubInstallationClientScope();

    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      undefined,
      'workflow',
      scope
    );
    await addReactionToPR(
      'installation-2',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      undefined,
      'workflow',
      scope
    );
    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'lite',
      undefined,
      'workflow',
      scope
    );

    expect(mockAuthorize).toHaveBeenCalledTimes(3);
    expect(mockAuth).toHaveBeenCalledTimes(3);
  });

  it('shares one authorization and token mint across concurrent check creation and reaction', async () => {
    const scope = createGitHubInstallationClientScope();

    const [checkRunId] = await Promise.all([
      createCheckRun(
        'installation-1',
        'acme',
        'widgets',
        'sha-1',
        {
          detailsUrl: 'https://app.example.com/code-reviews/review-1',
          output: { title: 'Kilo Code Review queued', summary: 'Waiting for a review slot...' },
        },
        'standard',
        undefined,
        'workflow',
        scope
      ),
      addReactionToPR(
        'installation-1',
        'acme',
        'widgets',
        7,
        'eyes',
        'standard',
        undefined,
        'workflow',
        scope
      ),
    ]);

    expect(checkRunId).toBe(777);
    expect(mockAuthorize).toHaveBeenCalledTimes(1);
    expect(mockAuth).toHaveBeenCalledTimes(1);
    expect(mockChecksCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'widgets',
        name: 'Kilo Code Review',
        head_sha: 'sha-1',
        status: 'queued',
      })
    );
    expect(mockReactionCreateForIssue).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      issue_number: 7,
      content: 'eyes',
    });
  });

  it('reaches neither provider method when shared effect authorization is rejected', async () => {
    mockAuthorize.mockRejectedValueOnce(new GitHubRuntimeAuthorizationError('suspended'));
    const scope = createGitHubInstallationClientScope();

    const results = await Promise.allSettled([
      createCheckRun(
        'installation-1',
        'acme',
        'widgets',
        'sha-1',
        {},
        'standard',
        undefined,
        'workflow',
        scope
      ),
      addReactionToPR(
        'installation-1',
        'acme',
        'widgets',
        7,
        'eyes',
        'standard',
        undefined,
        'workflow',
        scope
      ),
    ]);

    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(mockAuthorize).toHaveBeenCalledTimes(1);
    expect(mockAuth).not.toHaveBeenCalled();
    expect(mockChecksCreate).not.toHaveBeenCalled();
    expect(mockReactionCreateForIssue).not.toHaveBeenCalled();
  });

  it('mints separately for two requests with their own scopes', async () => {
    const firstScope = createGitHubInstallationClientScope();
    const secondScope = createGitHubInstallationClientScope();

    await createPRComment(
      'installation-1',
      'acme',
      'widgets',
      7,
      'first',
      'standard',
      undefined,
      'workflow',
      firstScope
    );
    await addReactionToPR(
      'installation-1',
      'acme',
      'widgets',
      7,
      'eyes',
      'standard',
      undefined,
      'workflow',
      secondScope
    );

    expect(mockAuthorize).toHaveBeenCalledTimes(2);
    expect(mockAuth).toHaveBeenCalledTimes(2);
  });

  it('retains an authorization denial for every later effect in the same request scope', async () => {
    mockAuthorize.mockRejectedValueOnce(new GitHubRuntimeAuthorizationError('suspended'));
    const scope = createGitHubInstallationClientScope();

    await expect(
      createPRComment(
        'installation-1',
        'acme',
        'widgets',
        7,
        'comment',
        'standard',
        undefined,
        'workflow',
        scope
      )
    ).rejects.toThrow(GitHubRuntimeAuthorizationError);
    await expect(
      addReactionToPR(
        'installation-1',
        'acme',
        'widgets',
        7,
        'eyes',
        'standard',
        undefined,
        'workflow',
        scope
      )
    ).rejects.toThrow(GitHubRuntimeAuthorizationError);

    expect(mockAuthorize).toHaveBeenCalledTimes(1);
    expect(mockAuth).not.toHaveBeenCalled();
  });

  it('evicts a transient token-mint rejection so later effects in the same scope can retry', async () => {
    mockAuth
      .mockRejectedValueOnce(new Error('GitHub 502 Bad Gateway'))
      .mockResolvedValueOnce({ token: 'installation-token', expiresAt: '2099-01-01T00:00:00Z' });
    const scope = createGitHubInstallationClientScope();

    await expect(
      createPRComment(
        'installation-1',
        'acme',
        'widgets',
        7,
        'comment',
        'standard',
        undefined,
        'workflow',
        scope
      )
    ).rejects.toThrow('GitHub 502 Bad Gateway');
    await expect(
      addReactionToPR(
        'installation-1',
        'acme',
        'widgets',
        7,
        'eyes',
        'standard',
        undefined,
        'workflow',
        scope
      )
    ).resolves.toBeUndefined();

    expect(mockAuthorize).toHaveBeenCalledTimes(2);
    expect(mockAuth).toHaveBeenCalledTimes(2);
  });

  it('authorizes each mint before creating an installation token', async () => {
    await expect(generateGitHubInstallationToken('installation-1')).resolves.toEqual({
      token: 'installation-token',
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    expect(mockAuthorize).toHaveBeenCalledWith(
      'installation-1',
      'standard',
      undefined,
      'workflow',
      undefined
    );
  });

  it('forwards the caller purpose and association to the authorization', async () => {
    await generateGitHubInstallationToken('installation-1', 'standard', 'pi_1', 'agent');

    expect(mockAuthorize).toHaveBeenCalledWith(
      'installation-1',
      'standard',
      'pi_1',
      'agent',
      undefined
    );
  });

  it('forwards integration, purpose and repository id for repository-scoped tokens', async () => {
    await expect(
      generateGitHubRepositoryInstallationToken(
        'installation-1',
        456,
        'standard',
        'pi_1',
        'code_review'
      )
    ).resolves.toEqual({
      token: 'installation-token',
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    expect(mockAuthorize).toHaveBeenCalledWith(
      'installation-1',
      'standard',
      'pi_1',
      'code_review',
      456
    );
  });

  it('denies a locally disconnected installation before token minting', async () => {
    mockAuthorize.mockRejectedValueOnce(
      new Error('GitHub installation is unavailable for runtime use')
    );

    await expect(generateGitHubInstallationToken('installation-1')).rejects.toThrow(
      'GitHub installation is unavailable for runtime use'
    );
    expect(mockAuth).not.toHaveBeenCalled();
  });

  it('requires a repository-scoped mint and a matching live ID at the stored checkout name', async () => {
    const candidate = {
      installationId: 'installation-1',
      integrationId: 'pi_1',
      appType: 'standard' as const,
      repositoryId: 41,
      repositoryFullName: 'fixture/repo',
    };
    mockRepository.mockResolvedValueOnce({ data: { id: 42, full_name: 'fixture/repo' } });
    await expect(verifyGitHubInstallationRepository(candidate)).resolves.toBe(false);
    expect(mockAuthorize).toHaveBeenCalledWith('installation-1', 'standard', 'pi_1', 'workflow');
    expect(mockAuth).toHaveBeenCalledWith({ type: 'installation', repositoryIds: [41] });
    mockRepository.mockResolvedValueOnce({ data: { id: 41, full_name: 'fixture/renamed' } });
    await expect(verifyGitHubInstallationRepository(candidate)).resolves.toBe(false);
    mockRepository.mockResolvedValueOnce({ data: { id: 41, full_name: 'fixture/repo' } });
    await expect(verifyGitHubInstallationRepository(candidate)).resolves.toBe(true);
  });

  it('uses default token authorization for collaborator permission lookups', async () => {
    await expect(
      getCollaboratorPermissionLevel(
        'installation-1',
        'acme',
        'widgets',
        'octocat',
        'standard',
        'pi_1'
      )
    ).resolves.toBe('write');

    expect(mockAuthorize).toHaveBeenCalledWith(
      'installation-1',
      'standard',
      'pi_1',
      'workflow',
      undefined
    );
    expect(mockPermission).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'widgets',
      username: 'octocat',
    });
  });

  it('does not look up collaborator permission when installation authorization fails', async () => {
    mockAuthorize.mockRejectedValueOnce(
      new Error('GitHub installation is unavailable for runtime use')
    );

    await expect(
      getCollaboratorPermissionLevel(
        'installation-1',
        'acme',
        'widgets',
        'octocat',
        'standard',
        'pi_1'
      )
    ).rejects.toThrow('GitHub installation is unavailable for runtime use');

    expect(mockAuth).not.toHaveBeenCalled();
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('treats an unknown collaborator as no answer', async () => {
    mockPermission.mockRejectedValueOnce({ status: 404, message: 'Not Found' });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
  });

  it('throws a credential-rejected lookup instead of reporting no answer', async () => {
    const credentialError = { status: 401, message: 'Bad credentials' };
    mockPermission.mockRejectedValueOnce(credentialError);

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toBe(credentialError);
  });

  it('treats a lookup 403 without rate-limit headers as no answer', async () => {
    mockPermission.mockRejectedValueOnce({
      status: 403,
      message: 'Resource not accessible by integration',
    });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
  });

  it('treats a lookup 422 as no answer', async () => {
    mockPermission.mockRejectedValueOnce({ status: 422, message: 'Validation Failed' });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
  });

  it('throws a rate-limit failure instead of reporting no answer', async () => {
    mockPermission.mockRejectedValueOnce({
      status: 429,
      message: 'rate limit exceeded',
      response: { headers: {} },
    });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toBeInstanceOf(GitHubRateLimitError);
  });

  it('throws a server failure instead of reporting no answer', async () => {
    const serverError = { status: 502, message: 'Bad gateway' };
    mockPermission.mockRejectedValueOnce(serverError);

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toBe(serverError);
  });

  it('returns no answer when the token mint answers 404 for the installation', async () => {
    mockAuth.mockRejectedValueOnce({ status: 404, message: 'Not Found' });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('returns no answer when the token mint rejects the runtime authorization', async () => {
    mockAuthorize.mockRejectedValueOnce(new GitHubRuntimeAuthorizationError('suspended'));

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
    expect(mockAuth).not.toHaveBeenCalled();
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('throws a credential-rejected token mint instead of reporting no answer', async () => {
    const credentialError = { status: 401, message: 'Bad credentials' };
    mockAuth.mockRejectedValueOnce(credentialError);

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toThrow(GitHubCredentialRejectionError);
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('returns no answer when the token mint answers 403 without rate-limit headers', async () => {
    mockAuth.mockRejectedValueOnce({
      status: 403,
      message: 'Resource not accessible by integration',
    });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('returns no answer when the token mint answers 422 for the installation', async () => {
    mockAuth.mockRejectedValueOnce({ status: 422, message: 'Validation Failed' });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).resolves.toBeNull();
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('throws a rate-limited token mint instead of reporting no answer', async () => {
    mockAuth.mockRejectedValueOnce({
      status: 429,
      message: 'rate limit exceeded',
      response: { headers: {} },
    });

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('throws a server-failed token mint instead of reporting no answer', async () => {
    const mintError = { status: 502, message: 'Bad gateway' };
    mockAuth.mockRejectedValueOnce(mintError);

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toBe(mintError);
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it('throws a network-failed token mint instead of reporting no answer', async () => {
    const mintError = new Error('getaddrinfo EAI_AGAIN api.github.com');
    mockAuth.mockRejectedValueOnce(mintError);

    await expect(
      getCollaboratorPermissionLevel('installation-1', 'acme', 'widgets', 'octocat')
    ).rejects.toBe(mintError);
    expect(mockPermission).not.toHaveBeenCalled();
  });
});
