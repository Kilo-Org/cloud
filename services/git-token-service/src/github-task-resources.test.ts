import { testSts } from './sts-test-fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubTaskGrant } from '@kilocode/worker-utils/github-task-grant';
import { GitHubTaskResources } from './github-task-resources.js';
import { authorizeGitHubTaskRequest } from './github-task-policy.js';

const repository = { id: 101, node_id: 'R_fixture', name: 'repo', owner: { login: 'acme' } };
const grant: GitHubTaskGrant = {
  revision: 1,
  scopeId: 'scope',
  taskRef: 'refs/heads/main',
  repository: { id: 101, nodeId: 'R_fixture', name: 'repo', owner: 'acme' },
};
const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  GITHUB_APP_CLIENT_ID: 'synthetic-client',
  STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'synthetic-secret' }),
};
const resources = () => new GitHubTaskResources('synthetic-user-token', env);
function pathOf(input: string | URL | Request): string {
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  return new URL(url).pathname;
}
const fetchMock = vi.fn();
let responses: Map<string, unknown>;
beforeEach(() => {
  responses = new Map<string, unknown>([
    ['/repos/acme/repo', repository],
    ['/repos/acme/other', { ...repository, id: 202, node_id: 'R_other', name: 'other' }],
    [
      '/applications/synthetic-client/token/scoped',
      { token: 'synthetic-scoped-token', installation: { repository_selection: 'selected' } },
    ],
  ]);
  fetchMock.mockReset().mockImplementation(async (input: string) => {
    const value = responses.get(new URL(input).pathname);
    return value instanceof Response
      ? value
      : value === undefined
        ? new Response(null, { status: 404 })
        : Response.json(value);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('trusted GitHub repository authority', () => {
  it('resolves stable IDs without inspecting branch protection', async () => {
    expect(
      await resources().issue('acme', 'repo', { scopeId: 'scope', taskRef: 'refs/heads/main' })
    ).toEqual(grant);
    expect(await resources().verify(grant, [])).toEqual({ owner: 'acme', repositoryIds: [101] });
    expect(
      fetchMock.mock.calls.every(([url]) => new URL(url).pathname === '/repos/acme/repo')
    ).toBe(true);
  });
  it.each([{ id: 202 }, { node_id: 'R_replacement' }, { owner: { login: 'personal-user' } }])(
    'rejects selected repository drift',
    async change => {
      responses.set('/repos/acme/repo', { ...repository, ...change });
      await expect(resources().verify(grant, [])).rejects.toMatchObject({
        reason: 'repository_mismatch',
      });
    }
  );
  it('adds only the requested same-owner repository to the credential scope', async () => {
    expect(
      await resources().verify(grant, [{ kind: 'repository-read', owner: 'acme', name: 'other' }])
    ).toEqual({ owner: 'acme', repositoryIds: [101, 202] });
  });
  it.each([
    { owner: 'acme', name: 'other', id: 202 },
    { owner: 'public-owner', name: 'public', id: 303 },
  ])('resolves repeated GraphQL selections of $owner/$name once', async ({ owner, name, id }) => {
    responses.set(`/repos/${owner}/${name}`, {
      id,
      node_id: `R_${name}`,
      name,
      private: false,
      owner: { login: owner },
    });
    const query = `{${Array.from(
      { length: 64 },
      (_, index) => `r${index}:repository(owner:"${owner}",name:"${name}"){name}`
    ).join(' ')}}`;
    const decision = authorizeGitHubTaskRequest(
      {
        method: 'POST',
        url: 'https://api.github.com/graphql',
        contentType: 'application/json',
        body: new TextEncoder().encode(JSON.stringify({ query })),
      },
      grant
    );
    if (!decision.allowed) throw new Error('Expected supported GraphQL aliases');
    expect(decision.checks).toHaveLength(64);
    expect(await resources().verify(grant, decision.checks)).toEqual({
      owner: 'acme',
      repositoryIds: owner === 'acme' ? [101, id] : [101],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new Headers(fetchMock.mock.calls.at(-1)?.[1].headers).has('authorization')).toBe(
      owner === 'acme'
    );
  });
  it('resolves repeated checks of the same node once', async () => {
    responses.set('/graphql', {
      data: { node: { __typename: 'Issue', repository: { databaseId: 101 } } },
    });
    await expect(
      resources().verify(
        grant,
        Array.from({ length: 64 }, () => ({ kind: 'repository-subject-node', nodeId: 'node' }))
      )
    ).resolves.toEqual({ owner: 'acme', repositoryIds: [101] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('allows fifteen distinct additional lookups within the sixteen-lookup budget', async () => {
    const checks = Array.from({ length: 15 }, (_, index) => ({
      kind: 'repository-read' as const,
      owner: 'acme',
      name: `extra-${index}`,
    }));
    for (const [index, check] of checks.entries()) {
      responses.set(`/repos/acme/${check.name}`, {
        ...repository,
        id: 202 + index,
        node_id: `R_${index}`,
        name: check.name,
      });
    }
    const scope = await resources().verify(grant, checks);
    expect(scope.repositoryIds).toHaveLength(16);
    expect(fetchMock).toHaveBeenCalledTimes(16);
  });
  it('rejects excessive distinct checks before any GitHub lookup', async () => {
    await expect(
      resources().verify(
        grant,
        Array.from({ length: 16 }, (_, index) => ({
          kind: 'repository-read',
          owner: 'acme',
          name: `extra-${index}`,
        }))
      )
    ).rejects.toMatchObject({ reason: 'operation_not_allowed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('measures one verification and one user-token exchange per request', async () => {
    for (let index = 0; index < 2; index++) {
      const authority = resources();
      const scope = await authority.verify(grant, []);
      await authority.scopeUserToken(scope);
    }
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/repos/acme/repo',
      '/applications/synthetic-client/token/scoped',
      '/repos/acme/repo',
      '/applications/synthetic-client/token/scoped',
    ]);
  });
  it('observes a changed provider repository identity on the next request', async () => {
    await resources().verify(grant, []);
    responses.set('/repos/acme/repo', { ...repository, id: 202 });
    await expect(resources().verify(grant, [])).rejects.toMatchObject({
      reason: 'repository_mismatch',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('keeps repository discovery credentials limited to the task repository', async () => {
    const scope = await resources().verify(grant, [{ kind: 'owner-read' }]);
    expect(scope).toEqual({ owner: 'acme', repositoryIds: [101] });
    await resources().scopeUserToken(scope);
    expect(JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body)).toEqual({
      access_token: 'synthetic-user-token',
      target: 'acme',
      repository_ids: [101],
    });
  });
  it('probes foreign public repositories without personal authorization', async () => {
    responses.set('/repos/public-owner/public', {
      ...repository,
      id: 303,
      name: 'public',
      private: false,
      owner: { login: 'public-owner' },
    });
    expect(
      await resources().verify(grant, [
        { kind: 'repository-read', owner: 'public-owner', name: 'public' },
      ])
    ).toEqual({ owner: 'acme', repositoryIds: [101] });
    const init = fetchMock.mock.calls.at(-1)?.[1];
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    expect(init.redirect).toBe('manual');
  });
  it.each([undefined, true])(
    'denies foreign private or unverifiable repositories even when the identity could read them',
    async privacy => {
      responses.set('/repos/personal-user/private', {
        ...repository,
        name: 'private',
        owner: { login: 'personal-user' },
        ...(privacy === undefined ? {} : { private: privacy }),
      });
      await expect(
        resources().verify(grant, [
          { kind: 'repository-read', owner: 'personal-user', name: 'private' },
        ])
      ).rejects.toMatchObject({ reason: 'repository_mismatch' });
      expect(new Headers(fetchMock.mock.calls.at(-1)?.[1].headers).has('authorization')).toBe(
        false
      );
    }
  );
  it.each(['PullRequest', 'Issue'])(
    'authorizes comments on a current-repository %s by node ID',
    async type => {
      responses.set('/graphql', {
        data: { node: { __typename: type, repository: { databaseId: 101 } } },
      });
      await expect(
        resources().verify(grant, [{ kind: 'repository-subject-node', nodeId: 'node' }])
      ).resolves.toMatchObject({ owner: 'acme' });
    }
  );
  it.each([
    { __typename: 'PullRequest', repository: { databaseId: 202 } },
    { __typename: 'Issue', repository: { databaseId: 303 } },
    { __typename: 'User' },
    null,
  ])('denies opaque write targets outside the current repository', async node => {
    responses.set('/graphql', { data: { node } });
    await expect(
      resources().verify(grant, [{ kind: 'repository-subject-node', nodeId: 'node' }])
    ).rejects.toMatchObject({ reason: 'operation_not_allowed' });
  });
  it('does not treat PR IDs as issue IDs', async () => {
    responses.set('/graphql', {
      data: { node: { __typename: 'PullRequest', repository: { databaseId: 101 } } },
    });
    await expect(
      resources().verify(grant, [{ kind: 'repository-issue-node', nodeId: 'PR' }])
    ).rejects.toMatchObject({ reason: 'operation_not_allowed' });
  });
  it('never follows repository redirects', async () => {
    responses.set(
      '/repos/acme/repo',
      new Response(null, {
        status: 301,
        headers: { Location: 'https://api.github.com/repos/personal-user/private' },
      })
    );
    await expect(resources().verify(grant, [])).rejects.toMatchObject({
      reason: 'source_unavailable',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it('scopes user credentials by stable repository IDs', async () => {
    expect(await resources().scopeUserToken({ owner: 'acme', repositoryIds: [101, 202] })).toBe(
      'synthetic-scoped-token'
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      access_token: 'synthetic-user-token',
      target: 'acme',
      repository_ids: [101, 202],
    });
  });
  it.each([
    { token: 'broad', installation: { repository_selection: 'all' } },
    {},
    new Response(null, { status: 403 }),
  ])('fails closed when credential narrowing fails', async value => {
    responses.set('/applications/synthetic-client/token/scoped', value);
    await expect(
      resources().scopeUserToken({ owner: 'acme', repositoryIds: [101] })
    ).rejects.toMatchObject({ reason: 'source_unavailable' });
  });
  it('caches scoped user tokens in TOKEN_CACHE and isolates by parent token, scope, and permissions', async () => {
    const store = new Map<string, string>();
    const tokenCache = {
      get: vi.fn(async (key: string, type?: string) => {
        const raw = store.get(key);
        if (raw === undefined) return null;
        return type === 'json' ? JSON.parse(raw) : raw;
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    };
    const cachedEnv = { ...env, TOKEN_CACHE: tokenCache as unknown as KVNamespace };
    const first = await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    const second = await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    expect(first).toBe('synthetic-scoped-token');
    expect(second).toBe('synthetic-scoped-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      access_token: 'user-token-a',
      target: 'acme',
      repository_ids: [101],
      permissions: { contents: 'write', pull_requests: 'write' },
    });

    await new GitHubTaskResources('user-token-b', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101, 202],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101],
      permissions: { contents: 'read', pull_requests: 'read' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it('reuses a cached scoped token that expires just beyond the five-minute safety margin', async () => {
    const store = new Map<string, string>();
    const tokenCache = {
      get: vi.fn(async (key: string, type?: string) => {
        const raw = store.get(key);
        if (raw === undefined) return null;
        return type === 'json' ? JSON.parse(raw) : raw;
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    };
    responses.set('/applications/synthetic-client/token/scoped', {
      token: 'synthetic-short-lived-scoped-token',
      expires_at: new Date(Date.now() + 6 * 60 * 1000).toISOString(),
      installation: { repository_selection: 'selected' },
    });
    const cachedEnv = { ...env, TOKEN_CACHE: tokenCache as unknown as KVNamespace };
    const first = await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101],
    });
    const second = await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
      owner: 'acme',
      repositoryIds: [101],
    });

    expect(first).toBe('synthetic-short-lived-scoped-token');
    expect(second).toBe(first);
    expect(tokenCache.get).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips TOKEN_CACHE write when expires_at is already in the past', async () => {
    const tokenCache = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => {}),
    };
    responses.set('/applications/synthetic-client/token/scoped', {
      token: 'synthetic-expired-scoped-token',
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      installation: { repository_selection: 'selected' },
    });
    const cachedEnv = { ...env, TOKEN_CACHE: tokenCache as unknown as KVNamespace };
    expect(
      await new GitHubTaskResources('user-token-a', cachedEnv).scopeUserToken({
        owner: 'acme',
        repositoryIds: [101],
      })
    ).toBe('synthetic-expired-scoped-token');
    expect(tokenCache.put).not.toHaveBeenCalled();
  });

  it('sends REST and GraphQL lookups through the egress and the scoped-token exchange direct', async () => {
    responses.set('/graphql', {
      data: { node: { __typename: 'Issue', repository: { databaseId: 101 } } },
    });
    const egressFetch = vi.fn(async (input: string | URL | Request) => {
      const path = pathOf(input);
      const value = responses.get(path);
      return value === undefined ? new Response(null, { status: 404 }) : Response.json(value);
    });
    const authority = new GitHubTaskResources(
      'synthetic-installation-token',
      env,
      undefined,
      egressFetch
    );

    const scope = await authority.verify(grant, [
      { kind: 'repository-subject-node', nodeId: 'node' },
    ]);
    await authority.scopeUserToken(scope);

    expect(egressFetch.mock.calls.map(([input]) => pathOf(input))).toEqual([
      '/repos/acme/repo',
      '/graphql',
    ]);
    expect(fetchMock.mock.calls.map(([input]) => pathOf(input))).toEqual([
      '/applications/synthetic-client/token/scoped',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      access_token: 'synthetic-installation-token',
      target: 'acme',
      repository_ids: [101],
    });
  });

  it('keeps every lookup direct without an egress fetch', async () => {
    await resources().verify(grant, []);
    expect(fetchMock.mock.calls.map(([input]) => pathOf(input))).toEqual(['/repos/acme/repo']);
  });

  it('never falls back to the direct path after an egress refusal', async () => {
    const egressFetch = vi.fn(async () => {
      throw new Error('egress refused');
    });
    const authority = new GitHubTaskResources(
      'synthetic-installation-token',
      env,
      undefined,
      egressFetch
    );

    await expect(authority.verify(grant, [])).rejects.toMatchObject({
      reason: 'source_unavailable',
    });
    expect(egressFetch).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
