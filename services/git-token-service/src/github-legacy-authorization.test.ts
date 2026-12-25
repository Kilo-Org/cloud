import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  redeemLegacyGitHubCapability,
  verifyLegacyGitHubRepositoryId,
} from './github-legacy-authorization.js';

const fetchMock = vi.fn();
const verify = () => verifyLegacyGitHubRepositoryId('acme', 'repo', 101, 'synthetic-legacy-token');
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const legacyClaims = {
  version: 2 as const,
  purpose: 'github_scm_session' as const,
  userId: 'user_1',
  owner: 'acme',
  repo: 'repo',
  source: 'user' as const,
  outboundContainerId: 'container-1',
  issuedAt: 1,
  expiresAt: 2,
  identity: {
    installationId: '123',
    accountLogin: 'acme',
    appType: 'standard' as const,
    gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
  },
};

describe('legacy user capability redemption', () => {
  it('forwards probed repository metadata to user token scoping', async () => {
    const scopeUserToken = vi.fn(async () => ({ success: true as const, token: 'scoped-token' }));
    const result = await redeemLegacyGitHubCapability(
      {
        capability: 'unused',
        outboundContainerId: 'container-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repositories/101/pulls',
      },
      legacyClaims,
      {
        resolveAuth: vi.fn(),
        resolveUserAuth: vi.fn(async () => ({
          success: true as const,
          githubToken: 'unscoped-token',
          installationId: '123',
          accountLogin: 'acme',
          appType: 'standard' as const,
          source: 'user' as const,
          ownedByOrganizationId: 'org_1',
          credentialSource: 'github_app' as const,
          repository: { id: 101, nodeId: 'R_repo' },
          gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
        })),
        scopeUserToken,
        verifyRepositoryNodeIds: vi.fn(),
        installationFetch: vi.fn(async () => null),
        matchesIdentity: () => true,
        formatAuthorization: (_url, token) => `Bearer ${token}`,
      }
    );

    expect(result).toMatchObject({
      success: true,
      authorization: 'Bearer scoped-token',
      source: 'user',
    });
    expect(scopeUserToken).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRepositoryId: 101,
        repository: { id: 101, nodeId: 'R_repo' },
      })
    );
  });

  it('rejects a provided_token repository ID mismatch against probed metadata without fetching', async () => {
    const verifyRepositoryNodeIds = vi.fn();
    const result = await redeemLegacyGitHubCapability(
      {
        capability: 'unused',
        outboundContainerId: 'container-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repositories/202/pulls',
      },
      legacyClaims,
      {
        resolveAuth: vi.fn(),
        resolveUserAuth: vi.fn(async () => ({
          success: true as const,
          githubToken: 'personal-token',
          installationId: '123',
          accountLogin: 'acme',
          appType: 'standard' as const,
          source: 'user' as const,
          ownedByOrganizationId: 'org_1',
          credentialSource: 'provided_token' as const,
          repository: { id: 101, nodeId: 'R_repo' },
          gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
        })),
        scopeUserToken: vi.fn(),
        verifyRepositoryNodeIds,
        installationFetch: vi.fn(async () => null),
        matchesIdentity: () => true,
        formatAuthorization: (_url, token) => `Bearer ${token}`,
      }
    );

    expect(result).toEqual({ success: false, reason: 'repository_mismatch' });
    expect(verifyRepositoryNodeIds).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('legacy attachment repository identity', () => {
  it('requires the exact repository ID and case-insensitive full name', async () => {
    fetchMock.mockResolvedValue(Response.json({ id: 101, full_name: 'Acme/Repo' }));
    expect(await verify()).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/acme/repo',
      expect.objectContaining({
        redirect: 'manual',
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Authorization: 'Bearer synthetic-legacy-token' }),
      })
    );
  });
  it.each([
    { id: 202, full_name: 'acme/repo' },
    { id: 101, full_name: 'acme/other' },
  ])('rejects authoritative identity mismatch %j', async value => {
    fetchMock.mockResolvedValue(Response.json(value));
    expect(await verify()).toBe('repository_mismatch');
  });
  it.each([302, 403, 404, 429, 503])(
    'fails closed on status %s without following redirects',
    async status => {
      fetchMock.mockResolvedValue(
        new Response('unavailable', { status, headers: { Location: 'https://example.com/other' } })
      );
      expect(await verify()).toBe('source_unavailable');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');
    }
  );
  it('fails closed when response cancellation rejects', async () => {
    const response = new Response(
      new ReadableStream({
        cancel() {
          throw new Error('cancel failed');
        },
      }),
      { status: 503 }
    );
    fetchMock.mockResolvedValue(response);
    expect(await verify()).toBe('source_unavailable');
  });
  it('sends the lookup through a supplied GitHub egress fetch instead of the direct path', async () => {
    const egressFetch = vi.fn(async () => Response.json({ id: 101, full_name: 'acme/repo' }));
    expect(
      await verifyLegacyGitHubRepositoryId(
        'acme',
        'repo',
        101,
        'synthetic-legacy-token',
        egressFetch
      )
    ).toBeNull();
    expect(egressFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/acme/repo',
      expect.objectContaining({ redirect: 'manual' })
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('fails closed on a network failure', async () => {
    fetchMock.mockRejectedValue(new Error('unavailable'));
    expect(await verify()).toBe('source_unavailable');
  });
  it('honors a configured GitHub API base URL override', async () => {
    fetchMock.mockResolvedValue(Response.json({ id: 101, full_name: 'acme/repo' }));
    expect(
      await verifyLegacyGitHubRepositoryId(
        'acme',
        'repo',
        101,
        'synthetic-legacy-token',
        null,
        'https://api.github.example.test///'
      )
    ).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.example.test/repos/acme/repo',
      expect.objectContaining({ redirect: 'manual' })
    );
  });
  it('redeems installation capabilities against a configured GitHub API base URL override', async () => {
    fetchMock.mockResolvedValue(Response.json({ id: 101, full_name: 'acme/repo' }));
    const result = await redeemLegacyGitHubCapability(
      {
        capability: 'unused',
        outboundContainerId: 'container-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repositories/101/pulls',
      },
      { ...legacyClaims, source: 'installation' as const },
      {
        resolveAuth: vi.fn(async () => ({
          success: true as const,
          githubToken: 'installation-token',
          installationId: '123',
          accountLogin: 'acme',
          appType: 'standard' as const,
          source: 'installation' as const,
          gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
        })),
        resolveUserAuth: vi.fn(),
        scopeUserToken: vi.fn(),
        verifyRepositoryNodeIds: vi.fn(),
        installationFetch: vi.fn(async () => null),
        matchesIdentity: () => true,
        formatAuthorization: (_url, token) => `Bearer ${token}`,
      },
      'https://api.github.example.test/'
    );

    expect(result).toMatchObject({
      success: true,
      authorization: 'Bearer installation-token',
      source: 'installation',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.example.test/repos/acme/repo',
      expect.objectContaining({ redirect: 'manual' })
    );
  });
  it.each([
    () => new Response('not-json'),
    () => Response.json({ id: '101', full_name: 'acme/repo' }),
    () => Response.json({ id: 101 }),
    () => new Response(null),
    () => Response.json({ id: 101, full_name: 'acme/repo', padding: 'x'.repeat(64 * 1024) }),
  ])('fails closed on malformed, empty, or oversized metadata %#', async response => {
    fetchMock.mockResolvedValue(response());
    expect(await verify()).toBe('source_unavailable');
  });
});
