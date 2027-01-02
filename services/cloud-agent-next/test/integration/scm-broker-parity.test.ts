import { createExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitTokenRPCEntrypoint } from '../../../git-token-service/src/index.js';
import { GitLabSessionCapabilityCodec } from '../../../git-token-service/src/gitlab-session-capability.js';
import type * as BitbucketResolver from '../../../git-token-service/src/bitbucket-runtime-token-resolver.js';
import { testSts } from '../../../git-token-service/src/sts-test-fixture.js';
import {
  RPC_TEST_PROPS,
  RPC_TEST_STS_ENV,
  withCloudAgentRpcTokens,
} from '../../../git-token-service/src/rpc-test-auth.js';
import { ContainersOutbound } from '../../src/sandbox-containers/containers-outbound.js';
import {
  prepareCredentialGrant,
  resolveSessionCredential,
} from '../../src/sandbox-control/session-credentials.js';
import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import type { Env, GitTokenService } from '../../src/types.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';

const doubles = vi.hoisted(() => ({ bitbucketSubject: vi.fn() }));
vi.mock(
  '../../../git-token-service/src/bitbucket-runtime-token-resolver.js',
  async importOriginal => ({
    ...(await importOriginal<typeof BitbucketResolver>()),
    resolveBitbucketCapabilitySubject: doubles.bitbucketSubject,
  })
);
const ORG = '11111111-1111-4111-8111-111111111111';
const INTEGRATION = '22222222-2222-4222-8222-222222222222';
const WORKSPACE = '33333333-3333-4333-8333-333333333333';
const REPOSITORY = '44444444-4444-4444-8444-444444444444';
const CREDENTIAL = '55555555-5555-4555-8555-555555555555';
const SANDBOX = 'sbx__scm_parity';
const SESSION = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKER = 'https://worker.example';
const KEY = Buffer.alloc(32, 7).toString('base64');
const UPSTREAM_TOKEN = 'synthetic-upstream-secret';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function harness(
  purpose: 'gitlab' | 'bitbucket',
  egressAllowlist?: string[],
  gitlabOrigin = 'https://gitlab.example',
  gitlabMembers: string[] = []
) {
  const binding = 'synthetic-containers-allocation';
  const entrypoint = new GitTokenRPCEntrypoint(
    Object.assign(createExecutionContext(), { props: RPC_TEST_PROPS }),
    {
      ...RPC_TEST_STS_ENV,
      STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: KEY }),
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-git-token-service-test-broker-key',
    } as ConstructorParameters<typeof GitTokenRPCEntrypoint>[1]
  );
  const identity = { accountId: 'synthetic-account', accountLogin: 'synthetic-login' };
  const current = { identity, credentialId: CREDENTIAL, version: 1, connected: true };
  Object.assign(entrypoint, {
    gitlabLookupService: {
      findGitLabIntegration: async () =>
        current.connected
          ? {
              success: true,
              integrationId: INTEGRATION,
              integrationType: 'oauth',
              accountId: current.identity.accountId,
              accountLogin: current.identity.accountLogin,
              metadata: { gitlab_instance_url: gitlabOrigin },
            }
          : { success: false, reason: 'not_connected' },
    },
    gitlabCredentialResolver: {
      getCredential: async () => ({
        status: 'available',
        token: UPSTREAM_TOKEN,
        source: { type: 'integration' },
        credentialId: current.credentialId,
        credentialVersion: current.version,
      }),
    },
  });
  const service = withCloudAgentRpcTokens(entrypoint);
  const bitbucketSubject = {
    integrationId: INTEGRATION,
    workspaceUuid: WORKSPACE,
    workspaceSlug: 'acme',
    repositoryUuid: REPOSITORY,
    repositoryFullName: 'acme/widgets',
    token: UPSTREAM_TOKEN,
    oauthCredentialId: CREDENTIAL,
  };
  doubles.bitbucketSubject.mockImplementation(async () =>
    current.connected
      ? { success: true, subject: { ...bitbucketSubject, oauthCredentialId: current.credentialId } }
      : { success: false, reason: 'not_connected' }
  );
  const gitlabCodec = new GitLabSessionCapabilityCodec(KEY);
  // The project of each issued GitLab capability, and of each one presented for redemption.
  const capabilityProjects = new Map<string, string>();
  const redeemedProjects: Array<string | undefined> = [];
  const issueGitLab = vi.fn(async (params: { outboundContainerId: string; gitUrl: string }) => {
    const projectPath = new URL(params.gitUrl).pathname.slice(1).replace(/\.git$/, '');
    const capability = gitlabCodec.issue({
      userId: 'synthetic-user',
      orgId: ORG,
      integrationId: INTEGRATION,
      outboundContainerId: params.outboundContainerId,
      instanceOrigin: gitlabOrigin,
      projectPath,
      authType: 'oauth',
      identity,
      source: { type: 'integration', credentialId: CREDENTIAL, credentialVersion: 1 },
    });
    capabilityProjects.set(capability, projectPath);
    return {
      success: true,
      capability,
      instanceOrigin: gitlabOrigin,
      instanceHost: new URL(gitlabOrigin).host,
      projectPath,
      integrationId: INTEGRATION,
      authType: 'oauth',
      identity,
      glabIsOAuth2: true,
    };
  });
  const broker = {
    issueGitLabSessionCapability: issueGitLab,
    issueBitbucketSessionCapability: service.issueBitbucketSessionCapability.bind(service),
    redeemGitLabSessionCapability: (
      params: Parameters<GitTokenRPCEntrypoint['redeemGitLabSessionCapability']>[0]
    ) => {
      redeemedProjects.push(capabilityProjects.get(params.capability));
      return service.redeemGitLabSessionCapability(params);
    },
    redeemBitbucketSessionCapability: service.redeemBitbucketSessionCapability.bind(service),
  };
  const env = {
    GIT_TOKEN_SERVICE: broker as unknown as GitTokenService,
    WORKER_URL: WORKER,
    KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
    KILO_OPENROUTER_BASE: 'https://api.kilo.ai',
    KILO_SESSION_INGEST_URL: 'https://ingest.kilosessions.ai',
  } as Env;
  const memberRepository = (projectPath: string) => ({
    identity: { platform: 'gitlab' as const, cloneUrl: `${gitlabOrigin}/${projectPath}.git` },
    repoFullName: projectPath,
    leaf: projectPath.slice(projectPath.lastIndexOf('/') + 1),
  });
  const prepared = await prepareCredentialGrant({
    env,
    provider: 'cloudflare-containers',
    ...(gitlabMembers.length > 0
      ? { environment: { repositories: ['acme/widgets', ...gitlabMembers].map(memberRepository) } }
      : {}),
    sandboxId: SANDBOX,
    outboundContainerId: binding,
    containmentEnabled: true,
    sessionId: SESSION,
    scopeId: SESSION,
    directory: '/workspace/parity',
    payload: {},
    source: {
      userId: 'synthetic-user',
      orgId: ORG,
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      repository:
        purpose === 'gitlab'
          ? { type: 'gitlab', url: `${gitlabOrigin}/acme/widgets.git` }
          : {
              type: 'bitbucket',
              url: 'https://bitbucket.org/acme/widgets.git',
              workspaceUuid: WORKSPACE,
              repositoryUuid: REPOSITORY,
              bitbucketIntegrationId: INTEGRATION,
            },
    },
  });
  let { grant } = prepared;
  if (!grant.scm?.alias || !grant.scm.capability) throw new Error('missing bound SCM fixture');
  const alias = grant.scm.alias;
  expect(JSON.stringify(prepared.payload)).toContain(alias);
  expect(JSON.stringify(prepared.payload)).not.toContain(grant.scm.capability.credential);
  expect(JSON.stringify(prepared)).not.toContain(UPSTREAM_TOKEN);
  const resolve = async (input: {
    credential: string;
    outboundContainerId: string;
    url: string;
    method: string;
  }) => {
    const result = await resolveSessionCredential({ env, grant, ...input });
    if (result) grant = result.grant;
    return result;
  };
  Object.assign(env, {
    SANDBOX_CONTAINERS: {
      idFromName: (id: string) => ({ toString: () => (id === SANDBOX ? binding : id) }),
    },
    SANDBOX_CONTROL: {
      getByName: () => ({
        resolveCredential: async (input: Parameters<typeof resolve>[0]) => {
          const result = await resolve(input);
          return result ? { credential: result.credential } : null;
        },
      }),
    },
  });
  const native = new ContainersOutbound(
    Object.assign(createExecutionContext(), {
      props: {
        containerId: binding,
        credentialTarget: 'sandbox',
        ...(egressAllowlist ? { egressAllowlist } : {}),
      },
    }),
    env
  );
  const upstreamRequests: Array<{ url: string; method: string; size: number }> = [];
  const upstream = vi.fn(async (request: Request) => {
    expect(request.redirect).toBe('manual');
    const authorization = request.headers.get('authorization');
    expect(
      authorization === `Bearer ${UPSTREAM_TOKEN}` ||
        authorization ===
          `Basic ${Buffer.from(`${purpose === 'gitlab' ? 'oauth2' : 'x-token-auth'}:${UPSTREAM_TOKEN}`).toString('base64')}`
    ).toBe(true);
    const bytes = await request.arrayBuffer();
    upstreamRequests.push({ url: request.url, method: request.method, size: bytes.byteLength });
    return new Response(null, {
      status: 307,
      headers: { Location: 'https://off-list.example/redirect' },
    });
  });
  vi.stubGlobal('fetch', upstream);
  async function send(url: string, method = 'GET', body?: Uint8Array, credential = alias) {
    const authorization = `Bearer ${credential}`;
    const init = { method, ...(body ? { body } : {}), headers: { Authorization: authorization } };
    return native.fetch(new Request(url, init));
  }
  return { send, upstreamRequests, redeemedProjects, current };
}

describe.each([
  { name: 'native unrestricted', egressAllowlist: undefined },
  {
    name: 'native restricted',
    egressAllowlist: ['gitlab.example', 'bitbucket.org', 'api.bitbucket.org'],
  },
])(
  '$name shared broker with real redemption and synthetic credential stores',
  ({ egressAllowlist }) => {
    it.each([
      'https://gitlab.example',
      ...(egressAllowlist ? [] : ['https://gitlab.example:8443']),
    ])('keeps GitLab project REST, Git and LFS policy through the adapter on %s', async origin => {
      const f = await harness('gitlab', egressAllowlist, origin);
      for (const [method, path] of [
        ['GET', '/api/v4/projects/acme%2Fwidgets/repository/archive.tar.gz'],
        ['POST', '/api/v4/projects/acme%2Fwidgets/merge_requests'],
        ['PATCH', '/api/v4/projects/acme%2Fwidgets/issues/1'],
        ['GET', '/acme/widgets.git/info/refs?service=git-upload-pack'],
        ['POST', '/acme/widgets.git/git-upload-pack'],
        ['POST', '/acme/widgets.git/git-receive-pack'],
        ['POST', '/acme/widgets.git/info/lfs/objects/batch'],
        ['POST', '/acme/widgets.git/info/lfs/locks'],
        ['POST', '/acme/widgets.git/info/lfs/locks/verify'],
        ['POST', '/acme/widgets.git/info/lfs/locks/1/unlock'],
      ]) {
        const before = f.upstreamRequests.length;
        expect((await f.send(`${origin}${path}`, method)).status).toBe(307);
        expect(f.upstreamRequests.length).toBe(before + 1);
      }
      for (const path of [
        '/api/v4/user',
        '/api/graphql',
        '/api/v4/projects/other%2Frepo/issues',
        '/api/v4/projects/42/issues',
        '/api/v4/projects/%ZZ/issues',
        '/api/v4/projects/acme%252Fwidgets/issues',
        '/acme/other.git/git-receive-pack',
        '/acme/widgets.git/archive/main.tar.gz',
        '/acme/widgets.git/%252e%252e%252fother.git/git-upload-pack',
      ]) {
        const before = f.upstreamRequests.length;
        expect((await f.send(`${origin}${path}`)).status).toBe(502);
        expect(f.upstreamRequests.length).toBe(before);
      }
      const body = new Uint8Array(2 * 1024 * 1024 + 17).fill(97);
      expect(
        (await f.send(`${origin}/acme/widgets.git/git-receive-pack`, 'POST', body)).status
      ).toBe(307);
      expect(f.upstreamRequests.at(-1)?.size).toBe(body.byteLength);
      for (const wrongOrigin of [
        origin.endsWith(':8443') ? 'https://gitlab.example' : 'https://gitlab.example:8443',
        'https://gitlab.example:9443',
      ]) {
        const before = f.upstreamRequests.length;
        expect((await f.send(`${wrongOrigin}/acme/widgets.git/info/refs`)).status).toBe(
          egressAllowlist ? 403 : 502
        );
        expect(f.upstreamRequests.length).toBe(before);
      }
      f.current.identity = { accountId: 'replaced-account', accountLogin: 'synthetic-login' };
      expect((await f.send(`${origin}/api/v4/projects/acme%2Fwidgets/issues`)).status).toBe(502);
      f.current.identity = { accountId: 'synthetic-account', accountLogin: 'synthetic-login' };
      f.current.version = 2;
      expect((await f.send(`${origin}/api/v4/projects/acme%2Fwidgets/issues`)).status).toBe(502);
    });

    it('gives each GitLab member its own capability and a non-member none', async () => {
      const f = await harness('gitlab', egressAllowlist, undefined, ['acme/gadgets']);
      for (const project of ['acme/widgets', 'acme/gadgets']) {
        for (const [method, path] of [
          ['GET', `/${project}.git/info/refs?service=git-upload-pack`],
          ['POST', `/${project}.git/git-receive-pack`],
          ['POST', `/${project}.git/info/lfs/objects/batch`],
          ['POST', `/api/v4/projects/${encodeURIComponent(project)}/merge_requests`],
        ]) {
          const upstream = f.upstreamRequests.length;
          const redeemed = f.redeemedProjects.length;
          expect((await f.send(`https://gitlab.example${path}`, method)).status).toBe(307);
          expect(f.upstreamRequests.length).toBe(upstream + 1);
          // Only the capability of the repository that the path names was presented.
          expect(f.redeemedProjects.slice(redeemed)).toEqual([project]);
        }
      }
      for (const path of [
        '/acme/other.git/git-upload-pack',
        '/api/v4/projects/acme%2Fother/issues',
      ]) {
        const upstream = f.upstreamRequests.length;
        expect((await f.send(`https://gitlab.example${path}`)).status).toBe(502);
        expect(f.upstreamRequests.length).toBe(upstream);
      }
    });

    if (egressAllowlist) {
      it('keeps the native restricted-egress denial of non-default GitLab ports', async () => {
        const f = await harness('gitlab', egressAllowlist, 'https://gitlab.example:8443');
        expect(
          (await f.send('https://gitlab.example:8443/acme/widgets.git/info/refs')).status
        ).toBe(403);
        expect(f.upstreamRequests).toEqual([]);
      });
    }

    it('keeps both Bitbucket hosts, traversal checks, and credential identity fences', async () => {
      const f = await harness('bitbucket', egressAllowlist);
      for (const url of [
        'https://bitbucket.org/acme/widgets.git/info/refs?service=git-upload-pack',
        'https://bitbucket.org/acme/widgets.git/git-receive-pack',
        'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests',
        'https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches/task',
      ]) {
        const before = f.upstreamRequests.length;
        expect((await f.send(url, 'POST')).status).toBe(307);
        expect(f.upstreamRequests.length).toBe(before + 1);
      }
      for (const url of [
        'https://api.bitbucket.org/2.0/user',
        'https://api.bitbucket.org/2.0/repositories/acme/other/pullrequests',
        'https://bitbucket.org/acme/other.git/git-upload-pack',
        'https://bitbucket.org/acme/widgets.git/%252e%252e%252fother.git/git-upload-pack',
        'https://api.bitbucket.org/2.0/repositories/acme%2Fwidgets/pullrequests',
      ]) {
        const before = f.upstreamRequests.length;
        expect((await f.send(url)).status).toBe(502);
        expect(f.upstreamRequests.length).toBe(before);
      }
      const before = f.upstreamRequests.length;
      f.current.credentialId = '66666666-6666-4666-8666-666666666666';
      expect(
        (await f.send('https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests'))
          .status
      ).toBe(502);
      expect(f.upstreamRequests.length).toBe(before);
      f.current.credentialId = CREDENTIAL;
      f.current.connected = false;
      expect((await f.send('https://bitbucket.org/acme/widgets.git/git-upload-pack')).status).toBe(
        502
      );
      expect(f.upstreamRequests.length).toBe(before);
      f.current.connected = true;
      expect(
        (
          await f.send(
            'https://bitbucket.org/acme/widgets.git/git-upload-pack',
            'GET',
            undefined,
            createControlPlaneCredential('sbx_foreign', 'bitbucket')
          )
        ).status
      ).toBe(502);
      expect(f.upstreamRequests.length).toBe(before);
    });
  }
);
