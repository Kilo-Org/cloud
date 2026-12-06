import { GitHubIdentityConflictError } from '@kilocode/db/github-identity';
import {
  LOCAL_STS_ISSUER,
  STS_GIT_TOKEN_SERVICE_ROUTES,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import type { GitTokenRoute } from '@kilocode/worker-utils/git-token-assertion';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  resetInternalAuthObservation,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SUBJECT,
  type UtsFixture,
} from '../../../../packages/worker-uts-auth/src/testing';
import {
  deleteBitbucketWorkspaceWebhooksFromTokenService,
  ensureBitbucketWorkspaceWebhookFromTokenService,
  fetchBitbucketCodeReviewSummaryFromTokenService,
  fetchBitbucketPullRequestFromTokenService,
  fetchBitbucketRepositoriesFromTokenService,
} from './integrations/platforms/bitbucket/token-service-client';
import { disconnectStoredGitHubUserAuthorization } from './integrations/platforms/github/user-authorization-client';
import {
  __resetGitHubUserAccessTokenClientForTests,
  getGitHubUserAccessToken,
} from './integrations/platforms/github/user-token-client';
import { fetchGitLabCredential } from './integrations/platforms/gitlab/credential-broker-client';
import { fetchBitbucketWorkspaceAccessToken } from './provider-review/bitbucket-authorization';
import { gitTokenServiceAuth } from './integrations/platforms/git-token-service-auth';

const mockReadSecret = jest.fn();
const mockServiceToken = jest.fn();
const mockDisconnect = jest.fn();
const mockGitHub = jest.fn();
const mockGitLab = jest.fn();
const mockList = jest.fn();
const mockWorkspace = jest.fn();
const mockPullRequest = jest.fn();
const mockSummary = jest.fn();
const mockProviderFetch = jest.fn();
let mockDestination = 'http://127.0.0.1:8802';
const mockBrowserSetup = jest.fn();
const mockBrowserAuthority = jest.fn();
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: (...args: unknown[]) => mockBrowserSetup(...args),
  decodeBrowserSessionCookie: () => ({
    handle: 'fixture-browser-handle',
    binding: 'fixture-binding',
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  isBrowserSessionBindingCurrent: (binding: string, current: string) => binding === current,
  utsBrowserSessionServingEnvironment: () => mockServingEnvironment,
}));
let mockServingEnvironment: string | null = null;
const mockDeployment = jest.fn();
const mockStsFrom = jest.fn();
const mockBoundGrant = jest.fn();
jest.mock('./internal-api-auth', () => ({
  webStsDeployment: (...args: unknown[]) => mockDeployment(...args),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: (...args: unknown[]) => mockStsFrom(...args),
}));
jest.mock('./integrations/platforms/github/forge-grant', () => ({
  ...jest.requireActual('./integrations/platforms/github/forge-grant'),
  boundGitHubForgeGrant: (...args: unknown[]) => mockBoundGrant(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockBrowserAuthority(...args),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  get GIT_TOKEN_SERVICE_API_URL() {
    return mockDestination;
  },
}));
jest.mock('@kilocode/web-shared/lib/sts-secret-transport', () => ({
  createVercelStsSecretReader:
    () =>
    (...args: unknown[]) =>
      mockReadSecret(...args),
}));
jest.mock('@kilocode/web-shared/lib/service-sender-sts', () => ({
  serviceSenderToken: (...args: unknown[]) => mockServiceToken(...args),
}));
jest.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }), { virtual: true });
jest.mock('./integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => ({}));
jest.mock('../../../../services/git-token-service/src/github-user-authorization-service', () => ({
  GitHubUserAuthorizationService: class {
    disconnectUserAuthorization = mockDisconnect;
    getUserAccessToken = mockGitHub;
  },
}));
jest.mock('../../../../services/git-token-service/src/gitlab-credential-broker-handler', () => ({
  ...jest.requireActual(
    '../../../../services/git-token-service/src/gitlab-credential-broker-handler'
  ),
  handleGitLabCredentialBrokerRequest: (...args: unknown[]) => mockGitLab(...args),
}));
jest.mock('../../../../services/git-token-service/src/bitbucket-runtime-token-resolver', () => ({
  listBitbucketRepositories: (...args: unknown[]) => mockList(...args),
}));
jest.mock(
  '../../../../services/git-token-service/src/bitbucket-workspace-access-token-authorization-service',
  () => ({
    BitbucketWorkspaceAccessTokenAuthorizationService: class {
      getAuthorization = mockWorkspace;
    },
  })
);
jest.mock('../../../../services/git-token-service/src/bitbucket-code-review-service', () => {
  const actual = jest.requireActual<{
    BitbucketCodeReviewService: new (
      env: FixtureEnv,
      dependencies: {
        fetch: typeof fetch;
        authorizationService: { getAuthorization: jest.Mock; invalidateAuthorization: jest.Mock };
      }
    ) => { getPullRequest: jest.Mock; getCodeReviewSummary: jest.Mock };
  }>('../../../../services/git-token-service/src/bitbucket-code-review-service');
  return {
    ...actual,
    BitbucketCodeReviewService: class extends actual.BitbucketCodeReviewService {
      constructor(env: FixtureEnv) {
        super(env, {
          fetch: mockProviderFetch,
          authorizationService: {
            getAuthorization: mockWorkspace,
            invalidateAuthorization: jest.fn(),
          },
        });
      }
      override getPullRequest = mockPullRequest;
      override getCodeReviewSummary = mockSummary;
    },
  };
});

type FixtureEnv = {
  NEXTAUTH_SECRET: { get: () => Promise<string> };
  GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
  INTERNAL_CREDENTIAL_ACCEPT?: string;
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
  GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS?: string;
  WORKER_ENV?: string;
  UTS_FEED?: UtsFixture['feed'];
};

const { default: worker } = jest.requireActual<{
  default: { fetch(request: Request, env: FixtureEnv): Promise<Response> };
}>('../../../../services/git-token-service/src/index');

const origin = 'http://127.0.0.1:8802';
const userId = 'fixture-user';
const bot = 'bot-code-review-fixture';
const organizationId = '11111111-1111-4111-8111-111111111111';
const workspace = {
  integrationId: '22222222-2222-4222-8222-222222222222',
  workspaceUuid: '33333333-3333-4333-8333-333333333333',
  workspaceSlug: 'fixture-workspace',
};
const repository = {
  repositoryUuid: '44444444-4444-4444-8444-444444444444',
  repositoryFullName: 'fixture-workspace/fixture-repo',
};
const target = {
  uuid: workspace.workspaceUuid,
  slug: workspace.workspaceSlug,
  displayName: 'Fixture',
};
const personal = { userId };
const org = { userId, orgId: organizationId };
const botOwner = { userId: bot, orgId: organizationId };
const callbackUrl = `https://app.example.test/api/webhooks/bitbucket/${workspace.integrationId}`;
const webhookFixture = 'fixture-webhook-value-for-local-tests-only';
const expected = { authorizationId: '55555555-5555-4555-8555-555555555555', credentialVersion: 2 };
const issuer = STS_ISSUERS.staging;
const disconnect = '/internal/github-user-authorizations/disconnect';
const ghToken = '/internal/github-user-authorizations/token';
const gitlab = '/internal/gitlab/credentials';
const bbList = '/internal/bitbucket/repositories';
const bbToken = '/internal/bitbucket/workspace-access-token';
const bbPr = '/internal/bitbucket/code-review/pull-request';
const bbSummary = '/internal/bitbucket/code-review/pull-request-summary';
const bbEnsure = '/internal/bitbucket/code-review/webhooks/ensure';
const bbDelete = '/internal/bitbucket/code-review/webhooks/delete';

async function fixture(mode: 'legacy-and-sts' | 'sts-only' | undefined) {
  const stsKey = await generateKeyPair('EdDSA', { extractable: true });
  const signer = await generateKeyPair('EdDSA', { extractable: true });
  const key = { ...(await exportJWK(signer.publicKey)), kid: 'fixture-web-key' };
  const nextAuthGet = jest.fn(async () => getEnvVariable('NEXTAUTH_SECRET'));
  const env: FixtureEnv = {
    // The raw dev profile reads the legacy secret binding; production reads only STS.
    WORKER_ENV: 'development',
    GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
    NEXTAUTH_SECRET: { get: nextAuthGet },
    INTERNAL_CREDENTIAL_ACCEPT: mode,
    STS_ENVIRONMENT: 'staging',
    STS_RESOURCE_ORIGIN: `https://${crypto.randomUUID()}.git-token-verifier.test`,
    GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS: JSON.stringify({ keys: [key] }),
  };
  const mint = async (route: GitTokenRoute, workload = 'web') => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: 'git-token-service',
      sub: `service:${workload}`,
      client_id: workload,
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      scope: STS_GIT_TOKEN_SERVICE_ROUTES[route].scope,
      req: workload,
      env: 'staging',
    })
      .setProtectedHeader({ typ: 'at+jwt', kid: 'fixture-sts-key', alg: 'EdDSA' })
      .sign(stsKey.privateKey);
  };
  mockReadSecret.mockResolvedValue(
    JSON.stringify({ ...(await exportJWK(signer.privateKey)), kid: key.kid })
  );
  mockServiceToken.mockImplementation(async (_env, spec: { scope: string }) => {
    const route = (Object.keys(STS_GIT_TOKEN_SERVICE_ROUTES) as GitTokenRoute[]).find(
      path => STS_GIT_TOKEN_SERVICE_ROUTES[path].scope === spec.scope
    );
    if (!route) throw new Error('Unexpected STS scope');
    return { kind: 'token', token: await mint(route) };
  });
  const sent: { path: string; headers: Headers; status: number; noStore: string | null }[] = [];
  let ensureRequest: Request | undefined;
  const jwks = { keys: [{ ...(await exportJWK(stsKey.publicKey)), kid: 'fixture-sts-key' }] };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === `${issuer}/.well-known/jwks.json`) return Response.json(jwks);
    if (url.origin !== origin && url.origin !== 'http://localhost:8802')
      throw new Error('Unexpected network destination');
    const req = new Request(url, init);
    if (url.pathname === bbEnsure) ensureRequest = req.clone();
    const response = await worker.fetch(req, env);
    sent.push({
      path: url.pathname,
      headers: req.headers,
      status: response.status,
      noStore: response.headers.get('cache-control'),
    });
    return response;
  });
  const resign = (payload: JWTPayload, typ = 'kilo-git-user+jwt') =>
    new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', typ, kid: key.kid })
      .sign(signer.privateKey);
  return { env, sent, nextAuthGet, mint, resign, getEnsureRequest: () => ensureRequest };
}

const senderFlag = 'GIT_TOKEN_SERVICE_SENDER_AUTH';

// One UTS fixture for the whole file: the receiver gate caches its verifier (and its feed
// binding) per environment on first use, exactly as one Worker isolate does in production.
// A second fixture would mint tokens the cached verifier cannot resolve.
let sharedUts: UtsFixture | undefined;
async function utsFixture(): Promise<UtsFixture> {
  sharedUts ??= await createUtsFixture();
  return sharedUts;
}
let savedEnv: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnv = process.env;
  process.env = { ...savedEnv };
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.GITHUB_DISCONNECT_TOKEN_ISSUER;
  delete process.env.GITHUB_USER_TOKEN_ISSUER;
  delete process.env.GIT_FORGE_TOKEN_ISSUER;
  mockServingEnvironment = null;
});
afterEach(async () => {
  jest.restoreAllMocks();
  resetInternalAuthObservation();
  mockDestination = origin;
  jest.clearAllMocks();
  process.env = savedEnv;
  await __resetGitHubUserAccessTokenClientForTests();
});

it.each(['sts', 'legacy'] as const)(
  'runs the same Git broker operations and actors over the %s wire',
  async mode => {
    if (mode === 'sts') process.env[senderFlag] = mode;
    else delete process.env[senderFlag];
    const { env, sent, nextAuthGet, getEnsureRequest } = await fixture(
      mode === 'sts' ? 'sts-only' : undefined
    );
    if (mode === 'legacy') {
      delete env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS;
      delete env.STS_RESOURCE_ORIGIN;
      delete env.STS_ENVIRONMENT;
    }
    mockDisconnect
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new GitHubIdentityConflictError());
    mockGitHub.mockResolvedValue({ connected: false, reason: 'not_connected' });
    mockGitLab.mockResolvedValue({ status: 'not_connected' });
    mockList.mockResolvedValue({ status: 'available', repositories: [] });
    mockWorkspace.mockResolvedValue({
      status: 'available',
      token: 'fixture-bitbucket-provider-token',
      workspace: target,
      integrationId: workspace.integrationId,
      organizationId,
      credentialId: expected.authorizationId,
      credentialVersion: expected.credentialVersion,
      providerScopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
    });
    mockPullRequest.mockResolvedValue({ success: false, reason: 'not_found' });
    mockSummary.mockResolvedValue({ success: true, summary: null });
    const hookId = '66666666-6666-4666-8666-666666666666';
    const unrelatedId = '77777777-7777-4777-8777-777777777777';
    const events = [
      'pullrequest:created',
      'pullrequest:updated',
      'pullrequest:fulfilled',
      'pullrequest:rejected',
    ];
    const unrelated = {
      uuid: unrelatedId,
      url: 'https://other.example.test/webhook',
      active: true,
      events,
      secret_set: false,
    };
    const expectedHook = { uuid: hookId, url: callbackUrl, active: true, events, secret_set: true };
    const hooks = new Map([[unrelatedId, unrelated]]);
    const hooksPath = `/2.0/workspaces/${workspace.workspaceSlug}/hooks`;
    mockProviderFetch.mockImplementation(async (input: string, init: RequestInit) => {
      const endpoint = new URL(input);
      expect(endpoint.origin).toBe('https://api.bitbucket.org');
      switch (init.method ?? 'GET') {
        case 'GET':
          expect(endpoint.pathname).toBe(hooksPath);
          return Response.json({ pagelen: 50, values: [...hooks.values()] });
        case 'POST':
        case 'PUT': {
          const creating = init.method === 'POST';
          expect(endpoint.pathname).toBe(creating ? hooksPath : `${hooksPath}/${hookId}`);
          expect(JSON.parse(String(init.body))).toMatchObject({
            url: callbackUrl,
            active: true,
            events,
            secret: webhookFixture,
          });
          hooks.set(hookId, expectedHook);
          return Response.json(expectedHook, { status: creating ? 201 : 200 });
        }
        case 'DELETE':
          expect(endpoint.pathname).toBe(`${hooksPath}/${hookId}`);
          expect(hooks.delete(hookId)).toBe(true);
          return new Response(null, { status: 204 });
        default:
          throw new Error('Unexpected provider operation');
      }
    });

    await expect(
      disconnectStoredGitHubUserAuthorization(userId, expected)
    ).resolves.toBeUndefined();
    await expect(
      disconnectStoredGitHubUserAuthorization(userId, { ...expected, credentialVersion: 1 })
    ).rejects.toBeInstanceOf(GitHubIdentityConflictError);
    const fetch = { op: 'fetch' } as const;
    const rotate = {
      op: 'rotate',
      staleAuthorizationId: expected.authorizationId,
      staleCredentialVersion: expected.credentialVersion,
    } as const;
    const report = { op: 'reportRejected', ...expected } as const;
    for (const body of [fetch, rotate, report]) await getGitHubUserAccessToken(userId, body);
    const integration = {
      credential: 'integration',
      integrationId: workspace.integrationId,
    } as const;
    const project = {
      credential: 'project-exact',
      integrationId: workspace.integrationId,
      projectId: '17',
    } as const;
    await fetchGitLabCredential(personal, integration);
    await fetchGitLabCredential({ userId: bot, organizationId }, project);
    await expect(
      fetchBitbucketRepositoriesFromTokenService(userId, organizationId)
    ).resolves.toEqual({ status: 'available', repositories: [] });
    await expect(fetchBitbucketRepositoriesFromTokenService(userId)).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
    await expect(
      fetchBitbucketWorkspaceAccessToken({
        userId,
        organizationId,
        integrationId: workspace.integrationId,
        expectedWorkspace: target,
      })
    ).resolves.toMatchObject({
      status: 'available',
      workspace: { uuid: target.uuid, slug: target.slug },
    });
    await fetchBitbucketPullRequestFromTokenService({
      botUserId: bot,
      organizationId,
      workspace,
      repository,
      pullRequestId: 17,
    });
    await fetchBitbucketCodeReviewSummaryFromTokenService({
      botUserId: bot,
      organizationId,
      workspace,
      repository,
      pullRequestId: 17,
    });
    await expect(
      ensureBitbucketWorkspaceWebhookFromTokenService({
        managerUserId: bot,
        organizationId,
        workspace,
        callbackUrl,
        secret: webhookFixture,
      })
    ).resolves.toMatchObject({ success: true });
    expect([...hooks]).toEqual([
      [unrelatedId, unrelated],
      [hookId, expectedHook],
    ]);
    const replay = getEnsureRequest();
    if (!replay) throw new Error('Expected the original webhook request');
    expect((await worker.fetch(replay, env)).status).toBe(200);
    expect([...hooks]).toEqual([
      [unrelatedId, unrelated],
      [hookId, expectedHook],
    ]);
    expect(mockProviderFetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(
      1
    );
    await expect(
      deleteBitbucketWorkspaceWebhooksFromTokenService({
        managerUserId: bot,
        organizationId,
        workspace,
        callbackUrl,
      })
    ).resolves.toEqual({ success: true });
    expect([...hooks]).toEqual([[unrelatedId, unrelated]]);

    expect(mockDisconnect.mock.calls).toEqual([
      [userId, expected],
      [userId, { ...expected, credentialVersion: 1 }],
    ]);
    expect(mockGitHub.mock.calls).toEqual([
      [userId, fetch],
      [userId, rotate],
      [userId, report],
    ]);
    expect(mockGitLab.mock.calls.map(([, actor, selector]) => [actor, selector])).toEqual([
      [personal, integration],
      [botOwner, project],
    ]);
    expect(mockList.mock.calls.map(([, actor]) => actor)).toEqual([org]);
    expect(mockPullRequest).toHaveBeenCalledWith({
      owner: botOwner,
      ...workspace,
      ...repository,
      pullRequestId: 17,
    });
    expect(mockSummary).toHaveBeenCalledWith({
      owner: botOwner,
      ...workspace,
      ...repository,
      pullRequestId: 17,
    });
    expect(mockWorkspace.mock.calls.map(([owner]) => owner)).toEqual([
      org,
      botOwner,
      botOwner,
      botOwner,
    ]);
    const expectedWire: GitTokenRoute[] = [
      disconnect,
      disconnect,
      ghToken,
      ghToken,
      ghToken,
      gitlab,
      gitlab,
      bbList,
      bbList,
      bbToken,
      bbPr,
      bbSummary,
      bbEnsure,
      bbDelete,
    ];
    expect(sent.map(call => call.path)).toEqual(expectedWire);
    expect(sent.map(call => call.status)).toEqual([
      200, 409, 200, 200, 200, 200, 200, 200, 403, 200, 200, 200, 200, 200,
    ]);
    const credentialRoutes = new Set<string>([ghToken, gitlab, bbToken]);
    expect(
      sent
        .filter(call => credentialRoutes.has(call.path))
        .every(call => call.noStore === 'no-store')
    ).toBe(true);
    for (const call of sent) {
      const auth = call.headers.get('authorization');
      const sts = call.headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
      const proof = call.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER);
      if (mode === 'legacy') {
        expect(auth).toMatch(/^Bearer /);
        expect(sts).toBeNull();
        expect(proof).toBeNull();
      } else {
        expect(auth).toBeNull();
        expect(sts).toMatch(/^Bearer /);
        if (!proof) throw new Error('Missing Git user proof');
        const claims = decodeJwt(proof);
        expect(Number(claims.exp) - Number(claims.iat)).toBe(60);
        if (call.path === ghToken || call.path === disconnect) expect(claims.org).toBeUndefined();
      }
    }
    if (mode === 'sts') {
      expect(nextAuthGet).not.toHaveBeenCalled();
      expect(mockServiceToken.mock.calls.map(([, request]) => request)).toEqual(
        expectedWire.map(path => STS_GIT_TOKEN_SERVICE_ROUTES[path])
      );
      expect(mockReadSecret).toHaveBeenCalledWith('GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY');
    } else {
      expect(mockServiceToken).not.toHaveBeenCalled();
      expect(mockReadSecret).not.toHaveBeenCalled();
    }
  }
);

it('requires both scoped STS workload and a live UTS browser actor before disconnect dispatch', async () => {
  process.env[senderFlag] = 'sts';
  process.env.GITHUB_DISCONNECT_TOKEN_ISSUER = 'uts';
  const { env, sent, mint, nextAuthGet } = await fixture('legacy-and-sts');
  const uts = await utsFixture();
  const browserScope = 'git-token-service:github-user-authorizations.disconnect';
  const sid = crypto.randomUUID();
  const claims = {
    aud: 'git-token-service',
    scope: browserScope,
    sub: userId,
    sid,
    client_id: 'kilo-web',
    exp: Math.floor(Date.now() / 1000) + 240,
  };
  const token = await uts.mint(claims);
  const browserMint = jest.fn(async () => ({ kind: 'ok', value: token }));
  mockDestination = 'http://localhost:8802';
  env.WORKER_ENV = uts.environment;
  env.UTS_FEED = uts.feed;
  mockBrowserSetup.mockReturnValue({
    environment: uts.environment,
    issuer: uts.issuer,
    client: { mintAccountToken: browserMint },
  });
  mockBrowserAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: userId },
    credential: 'fixture-cookie',
  });
  mockDisconnect.mockResolvedValue(undefined);
  const session = {
    headersList: new Headers({ cookie: 'browser=fixture' }),
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    webSessionPepper: 'fixture-binding',
  };
  await disconnectStoredGitHubUserAuthorization(userId, expected, session);
  expect(browserMint).toHaveBeenCalledWith('fixture-browser-handle', { scope: browserScope });
  expect(mockDisconnect).toHaveBeenCalledWith(userId, expected);
  expect(mockReadSecret).not.toHaveBeenCalled();
  expect(nextAuthGet).not.toHaveBeenCalled();
  const captured = sent[0]?.headers;
  if (!captured) throw new Error('Missing disconnect request');
  expect(captured.get(GIT_TOKEN_USER_ASSERTION_HEADER) === token).toBe(true);
  expect(captured.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(true);
  mockDisconnect.mockClear();

  const send = (headers: Headers, body: object = expected, path: GitTokenRoute = disconnect) =>
    worker.fetch(
      new Request(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
      env
    );
  const noWorkload = new Headers(captured);
  noWorkload.delete(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  expect((await send(noWorkload)).status).toBe(401);
  const wrongRoute = new Headers(captured);
  wrongRoute.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, `Bearer ${await mint(ghToken)}`);
  expect((await send(wrongRoute, expected, ghToken)).status).toBe(403);
  const revoked = new Headers(captured);
  revoked.set(
    GIT_TOKEN_USER_ASSERTION_HEADER,
    await uts.mint({ ...claims, sub: FIXTURE_REVOKED_SUBJECT })
  );
  expect((await send(revoked)).status).toBe(401);
  expect((await send(captured, { ...expected, userId: 'other-user' })).status).toBe(400);
  mockBrowserAuthority.mockResolvedValueOnce({
    kind: 'current',
    authority: { family: 'uts', user_id: 'other-user' },
    credential: 'fixture-cookie',
  });
  await expect(
    disconnectStoredGitHubUserAuthorization(userId, expected, session)
  ).rejects.toThrow();
  expect(sent).toHaveLength(1);

  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        jest.spyOn(Date, 'now').mockReturnValue(claims.exp * 1000);
        controller.enqueue(new TextEncoder().encode(JSON.stringify(expected)));
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: captured,
    body,
    duplex: 'half',
  };
  const expired = await worker.fetch(new Request(`${origin}${disconnect}`, init), env);
  expect(expired.status).toBe(401);
  expect(expired.headers.get('Cache-Control')).toBe('no-store');
  expect(mockDisconnect).not.toHaveBeenCalled();
});

it('lists Bitbucket repositories only with the Web STS caller token and an exact browser UTS proof', async () => {
  const listScope = 'git-token-service:bitbucket.repositories.read';
  const disconnectScope = 'git-token-service:github-user-authorizations.disconnect';
  process.env[senderFlag] = 'sts';
  process.env.GIT_FORGE_TOKEN_ISSUER = 'uts';
  const { env, sent, mint, nextAuthGet } = await fixture('legacy-and-sts');
  const uts = await utsFixture();
  const sid = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: 'git-token-service',
    scope: listScope,
    sub: userId,
    sid,
    org: organizationId,
    client_id: 'kilo-web',
    iat: now,
    exp: now + 240,
  };
  const token = await uts.mint(claims);
  const browserMint = jest.fn(async () => ({
    kind: 'ok',
    value: { token, sessionDeadline: now + 3600 },
  }));
  mockDestination = 'http://localhost:8802';
  env.WORKER_ENV = uts.environment;
  env.UTS_FEED = uts.feed;
  mockBrowserSetup.mockReturnValue({
    environment: uts.environment,
    issuer: uts.issuer,
    client: { mintAccountTokenWithDeadline: browserMint },
  });
  mockBrowserAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: userId },
    credential: 'fixture-cookie',
  });
  const listing = { status: 'available', repositories: [] };
  mockList.mockResolvedValue(listing);
  const session = {
    userId,
    headersList: new Headers({ cookie: 'browser=fixture' }),
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    webSessionPepper: 'fixture-binding',
  };

  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual(listing);
  expect(browserMint).toHaveBeenCalledWith('fixture-browser-handle', {
    scope: listScope,
    org: organizationId,
  });
  expect(mockList).toHaveBeenCalledWith(expect.anything(), org, undefined, undefined);
  expect(mockReadSecret).not.toHaveBeenCalled();
  expect(nextAuthGet).not.toHaveBeenCalled();
  const captured = sent[0]?.headers;
  if (!captured) throw new Error('Missing listing request');
  expect(captured.get(GIT_TOKEN_USER_ASSERTION_HEADER) === token).toBe(true);
  expect(captured.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(true);
  expect(captured.has('authorization')).toBe(false);
  mockList.mockClear();

  const send = async (headers: Headers, path: GitTokenRoute = bbList, body?: string) =>
    (await worker.fetch(new Request(`${origin}${path}`, { method: 'POST', headers, body }), env))
      .status;
  const withProof = async (fixtureClaims: Parameters<UtsFixture['mint']>[0]) => {
    const headers = new Headers(captured);
    headers.set(GIT_TOKEN_USER_ASSERTION_HEADER, await uts.mint(fixtureClaims));
    return headers;
  };
  const noWorkload = new Headers(captured);
  noWorkload.delete(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  expect(await send(noWorkload)).toBe(401);
  const otherRoute = new Headers(captured);
  otherRoute.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, `Bearer ${await mint(bbToken)}`);
  expect(await send(otherRoute, bbToken)).toBe(403);
  expect(await send(await withProof({ ...claims, sub: FIXTURE_REVOKED_SUBJECT }))).toBe(401);
  expect(await send(await withProof({ ...claims, org: undefined }))).toBe(403);
  expect(await send(await withProof({ ...claims, sid: undefined }))).not.toBe(200);
  expect(await send(await withProof({ ...claims, scope: disconnectScope }))).not.toBe(200);
  expect(await send(captured, bbList, '{}')).toBe(400);
  mockList.mockClear();
  expect(await send(captured)).toBe(200);
  expect(mockList).toHaveBeenCalledTimes(1);

  // The proof bound is strict: a live proof just under 2048 characters lists, and a value of
  // exactly 2048 characters is refused before the gate. Base64url cannot produce every length, so
  // the 2048-character value extends the signature of the longest live proof under the bound.
  let longest: string | undefined;
  for (let pad = 1; pad < 1600; pad++) {
    const candidate = await uts.mint({ ...claims, sid: `${sid}${'s'.repeat(pad)}` });
    if (candidate.length >= 2048) break;
    longest = candidate;
  }
  if (!longest || longest.length < 2045) throw new Error('Missing proof near the bound');
  const nearBound = new Headers(captured);
  nearBound.set(GIT_TOKEN_USER_ASSERTION_HEADER, longest);
  mockList.mockClear();
  expect(await send(nearBound)).toBe(200);
  expect(mockList).toHaveBeenCalledTimes(1);
  mockList.mockClear();
  const atBound = new Headers(captured);
  atBound.set(GIT_TOKEN_USER_ASSERTION_HEADER, longest.padEnd(2048, 'A'));
  expect(await send(atBound)).toBe(401);
  expect(mockList).not.toHaveBeenCalled();

  // A selected UTS call never downgrades to the legacy sender.
  delete process.env[senderFlag];
  const before = sent.length;
  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual({ status: 'not_connected' });
  expect(sent).toHaveLength(before);

  // Another user's browser authority refuses before any request.
  process.env[senderFlag] = 'sts';
  mockBrowserAuthority.mockResolvedValueOnce({
    kind: 'current',
    authority: { family: 'uts', user_id: 'other-user' },
    credential: 'fixture-cookie',
  });
  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual({ status: 'not_connected' });
  expect(sent).toHaveLength(before);

  // With the issuer off the same call keeps the signed-user STS arm and the same actor.
  delete process.env.GIT_FORGE_TOKEN_ISSUER;
  mockReadSecret.mockClear();
  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual(listing);
  expect(mockList).toHaveBeenCalledWith(expect.anything(), org, undefined, undefined);
  expect(sent.at(-1)?.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER) === token).toBe(false);
  expect(mockReadSecret).toHaveBeenCalled();
});

it('refuses service-only, cross-route, wrong workload, mixed, forged and rebound proofs without dispatch', async () => {
  process.env[senderFlag] = 'sts';
  const { env, sent, nextAuthGet, mint, resign } = await fixture('legacy-and-sts');
  mockDisconnect.mockResolvedValue(undefined);
  const admitted = jest.spyOn(console, 'log');
  await disconnectStoredGitHubUserAuthorization(userId, expected);
  expect(admitted).toHaveBeenCalledWith(expect.stringContaining('"event":"kilo_internal_auth"'));
  admitted.mockClear();
  const captured = sent[0]?.headers;
  const proof = captured?.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  if (!proof || !captured) throw new Error('Expected a paired disconnect wire');
  const payload = decodeJwt(proof);
  mockDisconnect.mockClear();
  resetInternalAuthObservation();
  // The Worker binds the feed in production; without it every UTS-shaped proof would answer the
  // gate's 500 configuration refusal instead of the token refusal under test.
  const uts = await utsFixture();
  env.UTS_FEED = uts.feed;
  env.WORKER_ENV = uts.environment;
  async function send({
    path = disconnect,
    headers = captured,
    body = JSON.stringify(expected),
    mode = 'legacy-and-sts',
  }: { path?: GitTokenRoute; headers?: Headers; body?: string; mode?: string } = {}) {
    return worker.fetch(new Request(`${origin}${path}`, { method: 'POST', body, headers }), {
      ...env,
      INTERNAL_CREDENTIAL_ACCEPT: mode,
    });
  }
  const withoutProof = new Headers(captured);
  withoutProof.delete(GIT_TOKEN_USER_ASSERTION_HEADER);
  expect((await send({ headers: withoutProof })).status).toBe(401);
  const withoutService = new Headers(captured);
  withoutService.delete(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  expect((await send({ headers: withoutService })).status).toBe(401);
  expect((await send({ path: ghToken })).status).toBe(403);
  expect(
    (await send({ body: JSON.stringify({ ...expected, credentialVersion: 99 }) })).status
  ).toBe(401);
  expect((await send({ body: ' '.repeat(16_001) })).status).toBe(400);
  expect((await send({ mode: 'legacy-only' })).status).toBe(401);
  const mixed = new Headers(captured);
  mixed.set('authorization', 'Bearer invalid');
  expect((await send({ headers: mixed })).status).toBe(400);
  const otherWorkload = new Headers(captured);
  otherWorkload.set(
    INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    `Bearer ${await mint(disconnect, 'cloud-agent-next')}`
  );
  expect((await send({ headers: otherWorkload })).status).toBe(403);
  const wrongServiceScope = new Headers(captured);
  wrongServiceScope.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, `Bearer ${await mint(ghToken)}`);
  expect((await send({ path: ghToken, headers: wrongServiceScope })).status).toBe(401);
  const now = Math.floor(Date.now() / 1000);
  const unpinned = await generateKeyPair('EdDSA');
  const wrongActor = await new SignJWT({ ...payload, sub: 'another-fixture-user' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'kilo-git-user+jwt', kid: 'fixture-web-key' })
    .sign(unpinned.privateKey);
  for (const replacement of [
    wrongActor,
    await resign({ ...payload, org: organizationId }),
    await resign({ ...payload, aud: ['git-token-service'] }),
    await resign({ ...payload, iss: 'unknown-issuer' }),
    await resign({ ...payload, env: 'production' }),
    await resign({ ...payload, iat: now - 60, exp: now }),
    await resign({ ...payload, iat: now + 10, exp: now + 20 }),
    await resign({ ...payload, iat: now, exp: now + 61 }),
    await resign(payload, 'at+jwt'),
  ]) {
    const headers = new Headers(captured);
    headers.set(GIT_TOKEN_USER_ASSERTION_HEADER, replacement);
    expect((await send({ headers })).status).toBe(401);
  }
  expect(mockDisconnect).not.toHaveBeenCalled();
  expect(mockGitHub).not.toHaveBeenCalled();
  expect(admitted).not.toHaveBeenCalled();
  expect(nextAuthGet).not.toHaveBeenCalled();
});

it.each([undefined, 'legacy'] as const)(
  'pins the confirmed production sender to STS when the switch is %s',
  async mode => {
    if (mode === undefined) delete process.env[senderFlag];
    else process.env[senderFlag] = mode;
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockDestination = 'https://git-token-service.kilosessions.ai';
    await fixture('sts-only');

    const { headers } = await gitTokenServiceAuth(
      disconnect,
      userId,
      undefined,
      JSON.stringify(expected)
    );

    expect(mockServiceToken).toHaveBeenCalledTimes(1);
    expect(headers[INTERNAL_SERVICE_AUTHORIZATION_HEADER]).toMatch(/^Bearer /);
    expect(headers.Authorization).toBeUndefined();
    expect(mockReadSecret).toHaveBeenCalledWith('GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY');
  }
);

it('refuses an off-origin destination before requesting either credential', async () => {
  process.env[senderFlag] = 'sts';
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  mockDestination = 'https://untrusted.example.test';
  await expect(
    gitTokenServiceAuth(disconnect, userId, undefined, JSON.stringify(expected))
  ).rejects.toThrow('Invalid Git token service STS destination');
  expect(mockServiceToken).not.toHaveBeenCalled();
  expect(mockReadSecret).not.toHaveBeenCalled();
});

it('does not send or downgrade when either STS credential is unavailable', async () => {
  process.env[senderFlag] = 'sts';
  const { sent, nextAuthGet } = await fixture('legacy-and-sts');
  mockServiceToken.mockResolvedValueOnce({
    kind: 'failed',
    failure: { errorName: 'FixtureFailure' },
  });
  await expect(disconnectStoredGitHubUserAuthorization(userId, expected)).rejects.toThrow();
  expect(mockServiceToken).toHaveBeenCalledTimes(1);
  expect(mockReadSecret).not.toHaveBeenCalled();
  mockReadSecret.mockRejectedValueOnce(new Error('Fixture signing key unavailable'));
  await expect(disconnectStoredGitHubUserAuthorization(userId, expected)).rejects.toThrow();
  expect(mockReadSecret).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([]);
  expect(nextAuthGet).not.toHaveBeenCalled();
});

it('refuses an assertion that expires while its matching request body is read', async () => {
  process.env[senderFlag] = 'sts';
  const { env, sent } = await fixture('sts-only');
  mockDisconnect.mockResolvedValue(undefined);
  await disconnectStoredGitHubUserAuthorization(userId, expected);
  const headers = sent[0]?.headers;
  const assertion = headers?.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  if (!headers || !assertion) throw new Error('Expected the signed disconnect request');
  const { exp } = decodeJwt(assertion);
  if (exp === undefined) throw new Error('Expected assertion expiry');
  mockDisconnect.mockClear();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        jest.spyOn(Date, 'now').mockReturnValue(exp * 1000);
        controller.enqueue(new TextEncoder().encode(JSON.stringify(expected)));
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers, body, duplex: 'half' };
  const response = await worker.fetch(new Request(`${origin}${disconnect}`, init), env);
  expect(response.status).toBe(401);
  expect(mockDisconnect).not.toHaveBeenCalled();
});

it('does not turn an STS transport refusal into a GitHub reconnect prompt', async () => {
  process.env[senderFlag] = 'sts';
  const { env, sent } = await fixture('sts-only');
  const pinned = env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS;
  const other = await generateKeyPair('EdDSA', { extractable: true });
  env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS = JSON.stringify({
    keys: [{ ...(await exportJWK(other.publicKey)), kid: 'fixture-web-key' }],
  });
  await expect(getGitHubUserAccessToken(userId, { op: 'fetch' })).resolves.toEqual({
    status: 'temporarily_unavailable',
  });
  expect(sent.map(({ status }) => status)).toEqual([401]);
  expect(mockGitHub).not.toHaveBeenCalled();

  env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS = pinned;
  mockGitHub.mockResolvedValue({ connected: false, reason: 'not_connected' });
  await expect(getGitHubUserAccessToken(userId, { op: 'fetch' })).resolves.toEqual({
    status: 'disconnected',
    reason: 'not_connected',
  });
});

it('releases the GitHub credential to a git-forge workflow token and never falls back', async () => {
  process.env[senderFlag] = 'sts';
  process.env.GITHUB_USER_TOKEN_ISSUER = 'uts';
  const { env, sent, nextAuthGet } = await fixture('legacy-and-sts');
  const uts = await utsFixture();
  const scope = 'git-token-service:github-user-authorizations.read';
  const grant = crypto.randomUUID();
  const mintCredential = 'fixture-workflow-mint-sts-token';
  mockDestination = 'http://localhost:8802';
  env.WORKER_ENV = uts.environment;
  env.UTS_FEED = uts.feed;
  mockServingEnvironment = uts.environment;
  mockDeployment.mockResolvedValue({
    environment: 'staging',
    issuer: LOCAL_STS_ISSUER,
    origin: 'http://localhost:3000',
  });
  mockStsFrom.mockResolvedValue(mintCredential);
  mockBoundGrant.mockResolvedValue(grant);
  const workflowToken = (claims: object = {}) =>
    uts.mint({
      aud: 'git-token-service',
      scope,
      sub: userId,
      sid: grant,
      client_id: 'kilo-web',
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    });
  let minted = '';
  const answer = async (claims: object = {}) => {
    minted = await workflowToken(claims);
    return Response.json({
      access_token: minted,
      token_type: 'Bearer',
      expires_in: 300,
      audience: 'git-token-service',
      scope,
    });
  };
  let mintAnswer = () => answer();
  const mints: { authorization: string | null; body: unknown }[] = [];
  const fixtureFetch = jest.mocked(globalThis.fetch).getMockImplementation();
  if (!fixtureFetch) throw new Error('fixture fetch missing');
  jest.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href !== `${uts.issuer}/internal/workflow-tokens`) return fixtureFetch(input, init);
    const request = new Request(url, init);
    mints.push({ authorization: request.headers.get('authorization'), body: await request.json() });
    return mintAnswer();
  });
  const fetchCredential = (user = userId) => getGitHubUserAccessToken(user, { op: 'fetch' });
  const credential = {
    connected: true,
    token: 'fixture-github-credential',
    expiresAtEpochMs: Date.now() + 3_600_000,
    githubLogin: 'fixture-login',
    authorizationId: expected.authorizationId,
    credentialVersion: expected.credentialVersion,
  };
  mockGitHub.mockResolvedValue(credential);

  await expect(fetchCredential()).resolves.toEqual({ status: 'connected', credential });
  expect(mockGitHub).toHaveBeenCalledWith(userId, { op: 'fetch' }, { grantId: grant });
  expect(mockStsFrom).toHaveBeenCalledWith(LOCAL_STS_ISSUER, {
    audience: 'uts',
    scope: 'uts:workflow-token.mint',
  });
  expect(mints).toEqual([
    { authorization: `Bearer ${mintCredential}`, body: { grant_id: grant, scope } },
  ]);
  const captured = sent[0]?.headers;
  if (!captured) throw new Error('Missing credential request');
  expect(captured.get(GIT_TOKEN_USER_ASSERTION_HEADER) === minted).toBe(true);
  expect(captured.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(true);
  expect(sent[0]?.noStore).toBe('no-store');
  // No web-signed assertion and no HS256 user token in the UTS arm.
  expect(mockReadSecret).not.toHaveBeenCalled();
  expect(nextAuthGet).not.toHaveBeenCalled();

  // The service no longer finds the grant bound to the connection.
  mockGitHub.mockResolvedValueOnce('grant_not_bound');
  await expect(fetchCredential()).resolves.toEqual({ status: 'disconnected', reason: 'revoked' });
  expect(sent.at(-1)?.status).toBe(403);

  // Refusals before the service: each is the answer, never a legacy send.
  const before = sent.length;
  mintAnswer = async () => Response.json({ error: 'access_denied' }, { status: 403 });
  await expect(fetchCredential()).resolves.toEqual({ status: 'disconnected', reason: 'revoked' });
  mintAnswer = async () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
  await expect(fetchCredential()).resolves.toEqual({ status: 'temporarily_unavailable' });
  mintAnswer = () => answer({ sub: 'other-user' });
  await expect(fetchCredential()).resolves.toEqual({ status: 'temporarily_unavailable' });
  mockBoundGrant.mockResolvedValueOnce(null);
  await expect(fetchCredential()).resolves.toEqual({
    status: 'disconnected',
    reason: 'not_connected',
  });
  mockDestination = origin;
  await expect(fetchCredential()).resolves.toEqual({ status: 'temporarily_unavailable' });
  expect(sent).toHaveLength(before);
  expect(mockReadSecret).not.toHaveBeenCalled();
  expect(nextAuthGet).not.toHaveBeenCalled();

  // A grant whose subject the feed revoked is refused by the service gate.
  mockDestination = 'http://localhost:8802';
  mintAnswer = () => answer({ sub: FIXTURE_REVOKED_SUBJECT });
  await expect(fetchCredential(FIXTURE_REVOKED_SUBJECT)).resolves.toEqual({
    status: 'disconnected',
    reason: 'revoked',
  });
  expect(sent.at(-1)?.status).toBe(401);
  expect(mockGitHub).toHaveBeenCalledTimes(2);
});

it('keeps a not-connected GitHub credential off grants and provider mints', async () => {
  process.env[senderFlag] = 'sts';
  const { sent } = await fixture('legacy-and-sts');
  mockGitHub.mockResolvedValue({ connected: false, reason: 'not_connected' });
  await expect(getGitHubUserAccessToken(userId, { op: 'fetch' })).resolves.toEqual({
    status: 'disconnected',
    reason: 'not_connected',
  });
  expect(mockGitHub).toHaveBeenCalledWith(userId, { op: 'fetch' });
  expect(mockBoundGrant).not.toHaveBeenCalled();
  expect(mockStsFrom).not.toHaveBeenCalled();
  expect(mockDeployment).not.toHaveBeenCalled();
  expect(mockReadSecret).toHaveBeenCalled();
  expect(sent.map(({ path }) => path)).toEqual([ghToken]);
});
