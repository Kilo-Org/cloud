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
  fetchBitbucketRepositoriesFromTokenService,
} from './integrations/platforms/bitbucket/token-service-client';
import { disconnectStoredGitHubUserAuthorization } from './integrations/platforms/github/user-authorization-client';
import {
  __resetGitHubUserAccessTokenClientForTests,
  getGitHubUserAccessToken,
} from './integrations/platforms/github/user-token-client';
import { fetchGitLabCredential } from './integrations/platforms/gitlab/credential-broker-client';
import { gitTokenServiceAuth } from './integrations/platforms/git-token-service-auth';

const mockReadSecret = jest.fn();
const mockServiceToken = jest.fn();
const mockDisconnect = jest.fn();
const mockGitHub = jest.fn();
const mockGitLab = jest.fn();
const mockList = jest.fn();
const mockWorkspace = jest.fn();
const mockWebResolveBitbucketGrant = jest.fn();
const mockLiveCodeReviewGrant = jest.fn();
const mockUnenrolledCodeReviewAllowed = jest.fn();
const mockDeleteWorkspaceWebhooks = jest.fn();
jest.mock('./integrations/platforms/bitbucket/code-review-grant', () => ({
  ...jest.requireActual('./integrations/platforms/bitbucket/code-review-grant'),
  resolveBitbucketCodeReviewGrant: (...args: unknown[]) => mockWebResolveBitbucketGrant(...args),
}));
const mockPullRequest = jest.fn();
const mockProviderFetch = jest.fn();
let mockDestination = 'http://127.0.0.1:8802';
const mockBrowserSetup = jest.fn();
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSetup(...args),
  existingBrowserSessionSetup: (...args: unknown[]) => mockBrowserSetup(...args),
  decodeBrowserSessionCookie: () => ({
    handle: 'fixture-browser-handle',
    binding: 'fixture-binding',
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  isBrowserSessionBindingCurrent: (binding: string, current: string) => binding === current,
  utsBrowserSessionServingEnvironment: () => mockServingEnvironment,
}));
let mockServingEnvironment: string | null = null;
const mockDeployment = jest.fn();
const mockStsFrom = jest.fn();
const mockBoundGrant = jest.fn();
let mockGitHubGrantResolution:
  | { kind: string; grantId?: string; authorizationId?: string }
  | undefined;
jest.mock('./internal-api-auth', () => ({
  webStsDeployment: (...args: unknown[]) => mockDeployment(...args),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsServiceTokenFrom: (...args: unknown[]) => mockStsFrom(...args),
  stsCallerToken: (...args: unknown[]) => mockServiceToken(...args),
}));
const mockGitLabForgeBearer = jest.fn();
jest.mock('./integrations/platforms/gitlab/forge-grant', () => ({
  ...jest.requireActual('./integrations/platforms/gitlab/forge-grant'),
  gitLabForgeBearer: (...args: unknown[]) => mockGitLabForgeBearer(...args),
}));
jest.mock('./integrations/platforms/github/forge-grant', () => ({
  ...jest.requireActual('./integrations/platforms/github/forge-grant'),
  resolveGitHubForgeGrant: async (...args: unknown[]) => {
    if (mockGitHubGrantResolution !== undefined) return mockGitHubGrantResolution;
    const grantId = await mockBoundGrant(...args);
    return typeof grantId === 'string' ? { kind: 'bound', grantId } : { kind: 'not_connected' };
  },
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  get GIT_TOKEN_SERVICE_API_URL() {
    return mockDestination;
  },
}));
jest.mock('@kilocode/web-shared/lib/sts-secret-transport', () => ({
  createVercelStsSecretReader: () =>
    Object.assign((...args: unknown[]) => mockReadSecret(...args), {
      readMany: async (names: readonly string[]) => {
        const values: Record<string, string> = {};
        const missing: string[] = [];
        for (const name of names) {
          const value = await mockReadSecret(name);
          if (value === undefined) missing.push(name);
          else values[name] = value;
        }
        return { values, missing: new Set(missing) };
      },
    }),
}));
jest.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }), { virtual: true });
// The receiver answers the live organization SSO policy from the real database; this wire test
// fixes its answer and supplies the binding the receiver checks. SSO itself has its own tests.
jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/worker-utils/organization-sso'),
  admitsInteractiveOrganizationCredential: jest.fn(async () => true),
}));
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
    ) => { getPullRequest: jest.Mock; deleteWorkspaceWebhooks: jest.Mock };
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
      override deleteWorkspaceWebhooks = mockDeleteWorkspaceWebhooks;
    },
  };
});
jest.mock('../../../../services/git-token-service/src/bitbucket-code-review-grant', () => ({
  isLiveBitbucketCodeReviewGrant: (...args: unknown[]) => mockLiveCodeReviewGrant(...args),
  isUnenrolledBitbucketCodeReviewAllowed: (...args: unknown[]) =>
    mockUnenrolledCodeReviewAllowed(...args),
}));

type FixtureEnv = {
  NEXTAUTH_SECRET: { get: () => Promise<string> };
  HYPERDRIVE: { connectionString: string };
  GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
  GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS?: string;
  GITHUB_USER_TOKEN_BEARER_ACCEPT?: string;
  GITLAB_CREDENTIALS_BEARER_ACCEPT?: string;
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
const issuer = STS_ISSUERS.development;
const disconnect = '/internal/github-user-authorizations/disconnect';
const ghToken = '/internal/github-user-authorizations/token';
const gitlab = '/internal/gitlab/credentials';
const bbList = '/internal/bitbucket/repositories';
const bbToken = '/internal/bitbucket/workspace-access-token';
const bbEnsure = '/internal/bitbucket/code-review/webhooks/ensure';

async function fixture() {
  const stsKey = await generateKeyPair('EdDSA', { extractable: true });
  const signer = await generateKeyPair('EdDSA', { extractable: true });
  const key = { ...(await exportJWK(signer.publicKey)), kid: 'fixture-web-key' };
  const nextAuthGet = jest.fn(async () => getEnvVariable('NEXTAUTH_SECRET'));
  const env: FixtureEnv = {
    // The raw dev profile reads the legacy secret binding; production reads only STS.
    WORKER_ENV: 'development',
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
    NEXTAUTH_SECRET: { get: nextAuthGet },
    STS_ENVIRONMENT: 'development',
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
      env: 'development',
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
    return await mint(route);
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
  const resign = (payload: JWTPayload, typ = 'kilo-git-user+jwt', kid = key.kid) =>
    new SignJWT(payload).setProtectedHeader({ alg: 'EdDSA', typ, kid }).sign(signer.privateKey);
  return { env, key, sent, nextAuthGet, mint, resign, getEnsureRequest: () => ensureRequest };
}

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
  delete process.env.VERCEL;
  delete process.env.STS_URL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  mockServingEnvironment = null;
});
afterEach(async () => {
  jest.restoreAllMocks();
  resetInternalAuthObservation();
  mockDestination = origin;
  mockGitHubGrantResolution = undefined;
  jest.clearAllMocks();
  process.env = savedEnv;
  await __resetGitHubUserAccessTokenClientForTests();
});

it('runs the same Git broker operations and actors over the sts wire', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { env, sent, nextAuthGet } = await fixture();
  // Runtime reads consult the grant bound to the connection and mint through the local UTS
  // issuer, exactly as the deployed workflow-grant exchange does.
  const uts = await utsFixture();
  mockDestination = 'http://localhost:8802';
  env.WORKER_ENV = uts.environment;
  env.UTS_FEED = uts.feed;
  env.GITHUB_USER_TOKEN_BEARER_ACCEPT = 'legacy-and-uts';
  env.GITLAB_CREDENTIALS_BEARER_ACCEPT = 'legacy-and-uts';
  mockServingEnvironment = uts.environment;
  mockDeployment.mockResolvedValue({
    environment: 'development',
    issuer: LOCAL_STS_ISSUER,
    origin: 'http://localhost:3000',
  });
  mockStsFrom.mockResolvedValue('fixture-workflow-mint-sts-token');
  mockBoundGrant.mockResolvedValue(crypto.randomUUID());
  mockGitLabForgeBearer.mockResolvedValue({
    kind: 'token',
    token: await uts.mint({
      aud: 'git-token-service',
      scope: 'git-token-service:gitlab.credentials.read',
      sub: bot,
      sid: crypto.randomUUID(),
      org: organizationId,
      client_id: 'kilo-web',
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
    actor: { userId: bot, organizationId },
  });
  const fixtureFetch = jest.mocked(globalThis.fetch).getMockImplementation();
  if (!fixtureFetch) throw new Error('fixture fetch missing');
  jest.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href !== `${uts.issuer}/internal/workflow-tokens`) return fixtureFetch(input, init);
    const request = new Request(url, init);
    const body = (await request.json()) as { grant_id: string; scope: string };
    const token = await uts.mint({
      aud: 'git-token-service',
      scope: body.scope,
      sub: userId,
      sid: body.grant_id,
      client_id: 'kilo-web',
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    return Response.json({
      access_token: token,
      token_type: 'Bearer',
      expires_in: 300,
      audience: 'git-token-service',
      scope: body.scope,
    });
  });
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

  await expect(disconnectStoredGitHubUserAuthorization(userId, expected)).resolves.toBeUndefined();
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
  await expect(fetchBitbucketRepositoriesFromTokenService(userId, organizationId)).resolves.toEqual(
    { status: 'available', repositories: [] }
  );
  await expect(fetchBitbucketRepositoriesFromTokenService(userId)).resolves.toEqual({
    status: 'temporarily_unavailable',
  });

  expect(mockDisconnect.mock.calls).toEqual([
    [userId, expected],
    [userId, { ...expected, credentialVersion: 1 }],
  ]);
  expect(mockGitHub.mock.calls).toEqual([
    [userId, fetch, { grantId: expect.any(String) }],
    [userId, rotate, { grantId: expect.any(String) }],
    [userId, report, { grantId: expect.any(String) }],
  ]);
  expect(mockGitLab.mock.calls.map(([, actor, selector]) => [actor, selector])).toEqual([
    [personal, integration],
    [botOwner, project],
  ]);
  expect(mockList.mock.calls.map(([, actor]) => actor)).toEqual([org]);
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
  ];
  expect(sent.map(call => call.path)).toEqual(expectedWire);
  expect(sent.map(call => call.status)).toEqual([200, 409, 200, 200, 200, 200, 200, 200, 403]);
  const credentialRoutes = new Set<string>([ghToken, gitlab]);
  expect(
    sent.filter(call => credentialRoutes.has(call.path)).every(call => call.noStore === 'no-store')
  ).toBe(true);
  for (const call of sent) {
    const auth = call.headers.get('authorization');
    const sts = call.headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
    const proof = call.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER);
    expect(auth).toBeNull();
    expect(sts).toMatch(/^Bearer /);
    if (!proof) throw new Error('Missing Git user proof');
    const claims = decodeJwt(proof);
    expect(Number(claims.exp) - Number(claims.iat)).toBe(60);
    if (call.path === ghToken || call.path === disconnect) expect(claims.org).toBeUndefined();
  }
  expect(nextAuthGet).not.toHaveBeenCalled();
  expect(mockServiceToken.mock.calls.map(([, request]) => request)).toEqual(
    expectedWire.map(path => STS_GIT_TOKEN_SERVICE_ROUTES[path])
  );
  expect(mockReadSecret).toHaveBeenCalledWith('GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY');
});

it('requires both scoped STS workload and a live UTS browser actor before disconnect dispatch', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { env, sent, mint, nextAuthGet } = await fixture();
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
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const browserMint = jest.fn(async () => ({
    kind: 'ok',
    value: { token, sessionDeadline: expiresAt },
  }));
  mockDestination = 'http://localhost:8802';
  env.WORKER_ENV = uts.environment;
  env.UTS_FEED = uts.feed;
  mockBrowserSetup.mockReturnValue({
    environment: uts.environment,
    issuer: uts.issuer,
    client: { mintAccountTokenWithDeadline: browserMint },
  });
  mockDisconnect.mockResolvedValue(undefined);
  const session = {
    headersList: new Headers({ cookie: 'browser=fixture' }),
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    utsBrowserSession: {
      handle: 'fixture-browser-handle',
      expiresAt,
      generation: sid,
      reservationLive: false,
      sso: null,
    },
  };
  await disconnectStoredGitHubUserAuthorization(userId, expected, session);
  expect(browserMint).toHaveBeenCalledWith(
    'fixture-browser-handle',
    { scope: browserScope },
    undefined
  );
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
  await expect(
    disconnectStoredGitHubUserAuthorization(userId, expected, {
      ...session,
      utsBrowserSession: { ...session.utsBrowserSession, reservationLive: true },
    })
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
  process.env.STS_URL = 'http://localhost:8825';
  const { env, sent, mint, nextAuthGet } = await fixture();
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
  const listing = { status: 'available', repositories: [] };
  mockList.mockResolvedValue(listing);
  const session = {
    userId,
    headersList: new Headers({ cookie: 'browser=fixture' }),
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    webSessionPepper: 'fixture-binding',
    utsBrowserSession: {
      handle: 'fixture-browser-handle',
      expiresAt: now + 3600,
      generation: sid,
      reservationLive: false,
      sso: null,
    },
  };

  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual(listing);
  expect(browserMint).toHaveBeenCalledWith(
    'fixture-browser-handle',
    { scope: listScope, org: organizationId },
    undefined
  );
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
  expect(mockList).not.toHaveBeenCalled();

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
  expect(await send(nearBound)).toBe(200);
  expect(mockList).toHaveBeenCalledTimes(1);
  mockList.mockClear();
  const atBound = new Headers(captured);
  atBound.set(GIT_TOKEN_USER_ASSERTION_HEADER, longest.padEnd(2048, 'A'));
  expect(await send(atBound)).toBe(401);
  expect(mockList).not.toHaveBeenCalled();

  // A selected UTS call never downgrades to the legacy sender.
  delete process.env.STS_URL;
  const before = sent.length;
  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual({ status: 'not_connected' });
  expect(sent).toHaveLength(before);

  // Another user's browser session refuses before any request.
  process.env.STS_URL = 'http://localhost:8825';
  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, {
      ...session,
      userId: 'other-user',
    })
  ).resolves.toEqual({ status: 'not_connected' });
  expect(sent).toHaveLength(before);

  mockReadSecret.mockClear();
  await expect(
    fetchBitbucketRepositoriesFromTokenService(userId, organizationId, session)
  ).resolves.toEqual(listing);
  expect(mockList).toHaveBeenCalledWith(expect.anything(), org, undefined, undefined);
  expect(sent.at(-1)?.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER) === token).toBe(true);
});

it('binds each Git assertion to its own algorithm and key during rotation', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { env, key, sent, resign } = await fixture();
  const pair = await generateKeyPair('ES384', { extractable: true });
  const next = { ...(await exportJWK(pair.publicKey)), alg: 'ES384', kid: 'next', use: 'sig' };
  env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS = JSON.stringify({ keys: [key, next] });
  mockDisconnect.mockResolvedValue(undefined);
  await disconnectStoredGitHubUserAuthorization(userId, expected);
  const captured = sent[0]?.headers;
  const legacy = captured?.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  if (!captured || !legacy) throw new Error('Expected the signed disconnect request');
  const payload = decodeJwt(legacy);
  const typ = 'kilo-git-user+jwt';
  const send = async (assertion: string) => {
    const headers = new Headers(captured);
    headers.set(GIT_TOKEN_USER_ASSERTION_HEADER, assertion);
    const request = new Request(`${origin}${disconnect}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(expected),
    });
    return worker.fetch(request, env);
  };

  const valid = await new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES384', typ, kid: next.kid })
    .sign(pair.privateKey);
  expect((await send(valid)).ok).toBe(true);
  expect(mockDisconnect.mock.calls).toEqual([
    [userId, expected],
    [userId, expected],
  ]);
  mockDisconnect.mockClear();
  for (const assertion of [
    await new SignJWT(payload)
      .setProtectedHeader({ alg: 'ES384', typ, kid: key.kid })
      .sign(pair.privateKey),
    await resign(payload, typ, next.kid),
    valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A'),
  ]) {
    expect((await send(assertion)).status).toBe(401);
  }

  const p256 = await generateKeyPair('ES256');
  for (const invalid of [
    { ...next, ...(await exportJWK(p256.publicKey)) },
    { ...next, alg: 'EdDSA' },
    { ...next, alg: undefined },
    { ...key, kid: next.kid, alg: 'ES384' },
    { ...next, d: (await exportJWK(pair.privateKey)).d },
    { ...next, x: 'A'.repeat(63) },
    { ...next, y: `${'A'.repeat(63)}=` },
    { ...next, kid: key.kid },
  ]) {
    env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS = JSON.stringify({ keys: [key, invalid] });
    expect((await send(legacy)).status).toBe(503);
  }
  expect(mockDisconnect).not.toHaveBeenCalled();
});

it('refuses service-only, cross-route, wrong workload, mixed, forged and rebound proofs without dispatch', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { env, sent, nextAuthGet, mint, resign } = await fixture();
  // The UTS gate classifies an `at+jwt` bearer and then needs its feed to verify it; without a
  // feed it reports `server_misconfigured` before it can refuse the forged signature.
  const uts = await utsFixture();
  env.UTS_FEED = uts.feed;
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
  async function send({
    path = disconnect,
    headers = captured,
    body = JSON.stringify(expected),
  }: { path?: GitTokenRoute; headers?: Headers; body?: string } = {}) {
    return worker.fetch(new Request(`${origin}${path}`, { method: 'POST', body, headers }), env);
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
    const response = await send({ headers });
    expect(response.status).toBe(401);
  }
  expect(mockDisconnect).not.toHaveBeenCalled();
  expect(mockGitHub).not.toHaveBeenCalled();
  expect(admitted).not.toHaveBeenCalled();
  expect(nextAuthGet).not.toHaveBeenCalled();
});

it('uses STS in confirmed production', async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  mockDestination = 'https://git-token-service.kilosessions.ai';
  await fixture();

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
});

it('refuses an off-origin destination before requesting either credential', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  mockDestination = 'https://untrusted.example.test';
  await expect(
    gitTokenServiceAuth(disconnect, userId, undefined, JSON.stringify(expected))
  ).rejects.toThrow('Service credential refused: insecure_url');
  expect(mockServiceToken).not.toHaveBeenCalled();
  expect(mockReadSecret).not.toHaveBeenCalled();
});

it('does not send or downgrade when either STS credential is unavailable', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { sent, nextAuthGet } = await fixture();
  mockServiceToken.mockRejectedValueOnce(new Error('FixtureFailure'));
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
  process.env.STS_URL = 'http://localhost:8825';
  const { env, sent } = await fixture();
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

it('releases the GitHub credential to a git-forge workflow token and never falls back', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { env, sent, nextAuthGet } = await fixture();
  const uts = await utsFixture();
  const scope = 'git-token-service:github-user-authorizations.read';
  const grant = crypto.randomUUID();
  const mintCredential = 'fixture-workflow-mint-sts-token';
  mockDestination = 'http://localhost:8802';
  env.GITHUB_USER_TOKEN_BEARER_ACCEPT = 'legacy-and-uts';
  env.WORKER_ENV = uts.environment;
  env.UTS_FEED = uts.feed;
  mockServingEnvironment = uts.environment;
  mockDeployment.mockResolvedValue({
    environment: 'development',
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
  // A revoked UTS proof is the receiver's admission refusal, not a grant-specific one: retryable.
  await expect(fetchCredential(FIXTURE_REVOKED_SUBJECT)).resolves.toEqual({
    status: 'temporarily_unavailable',
  });
  expect(sent.at(-1)?.status).toBe(401);
  expect(mockGitHub).toHaveBeenCalledTimes(2);
});

it('releases the GitHub credential to the unenrolled fallback and refuses enrollment', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { sent } = await fixture();
  mockDestination = origin;
  const credential = {
    connected: true,
    token: 'fixture-github-credential',
    expiresAtEpochMs: Date.now() + 3_600_000,
    githubLogin: 'fixture-login',
    authorizationId: expected.authorizationId,
    credentialVersion: expected.credentialVersion,
  };
  mockGitHubGrantResolution = {
    kind: 'unenrolled',
    authorizationId: expected.authorizationId,
  };
  mockGitHub.mockResolvedValueOnce(credential);

  await expect(getGitHubUserAccessToken(userId, { op: 'fetch' })).resolves.toEqual({
    status: 'connected',
    credential,
  });
  expect(sent.at(-1)?.path).toBe('/internal/unenrolled/github-user-authorizations/token');
  // The receiver dispatched the STS arm: no grant binding and an Ed25519 assertion, not a UTS
  // token.
  expect(mockGitHub).toHaveBeenLastCalledWith(userId, { op: 'fetch' });
  const proof = sent.at(-1)?.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  if (!proof) throw new Error('Missing Git user proof');
  expect(decodeJwt(proof)).toMatchObject({ sub: userId });
  expect(decodeJwt(proof).sid).toBeUndefined();

  // A concurrent enrollment closes the receiver arm; Web maps the refusal and never retries legacy.
  mockGitHub.mockResolvedValueOnce('grant_not_bound');
  await expect(getGitHubUserAccessToken(userId, { op: 'fetch' })).resolves.toEqual({
    status: 'disconnected',
    reason: 'revoked',
  });
  expect(sent.at(-1)?.status).toBe(403);
});

it('sends the unenrolled GitLab read on the prefixed fallback route', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { sent } = await fixture();
  mockDestination = origin;
  const actor = { userId, organizationId };
  const project = {
    credential: 'project-exact' as const,
    integrationId: workspace.integrationId,
    projectId: '17',
  };

  mockGitLabForgeBearer.mockResolvedValueOnce({ kind: 'unenrolled' });
  mockGitLab.mockResolvedValueOnce({
    status: 'available',
    token: 'glpat-fixture',
    instanceUrl: 'https://gitlab.example.test',
    glabIsOAuth2: false,
  });
  await expect(fetchGitLabCredential(actor, project)).resolves.toMatchObject({
    status: 'available',
    token: 'glpat-fixture',
  });
  const call = mockGitLab.mock.calls.at(-1);
  if (!call) throw new Error('Missing GitLab broker call');
  expect(call[4]).toBeUndefined();
  expect(call[5]).toEqual({ includeIdentity: true, unenrolledFallback: true });
  expect(sent.at(-1)?.path).toBe('/internal/unenrolled/gitlab/credentials');

  // A concurrent enrollment at the receiver refuses the claimed fallback.
  mockGitLabForgeBearer.mockResolvedValueOnce({ kind: 'unenrolled' });
  mockGitLab.mockResolvedValueOnce({ status: 'reconnect_required' });
  await expect(fetchGitLabCredential(actor, project)).resolves.toEqual({
    status: 'reconnect_required',
  });
});

it('deletes the code-review webhook under the unenrolled fallback and refuses enrollment', async () => {
  process.env.STS_URL = 'http://localhost:8825';
  const { sent } = await fixture();
  mockDestination = origin;
  mockWebResolveBitbucketGrant.mockResolvedValue({ kind: 'unenrolled' });
  const params = {
    managerUserId: userId,
    organizationId,
    workspace,
    callbackUrl: `https://app.example.test/api/webhooks/bitbucket/${workspace.integrationId}`,
  };

  mockUnenrolledCodeReviewAllowed.mockResolvedValueOnce(true);
  mockDeleteWorkspaceWebhooks.mockResolvedValueOnce({ success: true });
  await expect(deleteBitbucketWorkspaceWebhooksFromTokenService(params)).resolves.toEqual({
    success: true,
  });
  expect(sent.at(-1)?.path).toBe('/internal/unenrolled/bitbucket/code-review/webhooks/delete');
  // The webhook cleanup is not repository-scoped, so the fallback check omits the repository.
  const resolverInput = mockWebResolveBitbucketGrant.mock.calls.at(-1)?.[0];
  expect(resolverInput).toMatchObject({ organizationId, workspace });
  expect(resolverInput).not.toHaveProperty('repository');
  expect(mockUnenrolledCodeReviewAllowed).toHaveBeenLastCalledWith(expect.anything(), {
    organizationId,
    integrationId: workspace.integrationId,
    workspaceUuid: workspace.workspaceUuid,
    workspaceSlug: workspace.workspaceSlug,
  });

  // A concurrent enrollment at the receiver is a final refusal, never a legacy retry.
  mockUnenrolledCodeReviewAllowed.mockResolvedValueOnce(false);
  await expect(deleteBitbucketWorkspaceWebhooksFromTokenService(params)).resolves.toEqual({
    success: false,
    reason: 'authorization_required',
  });
  expect(mockDeleteWorkspaceWebhooks).toHaveBeenCalledTimes(1);
});
