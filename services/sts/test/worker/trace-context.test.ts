import { createExecutionContext } from 'cloudflare:test';
import { STS_TOKEN_HTTP_PATH } from '@kilocode/sts-contracts';
import { exportPKCS8, generateKeyPair } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveBundle } from '../../src/broker';
import { CloudflareTokens } from '../../src/cloudflare/client';
import {
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_MINTING_TOKEN_SECRET,
  DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
  GITHUB_APP_PRIVATE_KEY_SECRET,
  MINTING_FOLDER,
  type CloudflareDeployPins,
} from '../../src/constants';
import type { DbMigrationPostgresClient } from '../../src/db-migration-leases/postgres';
import {
  serveDbMigrationLease,
  serveDbMigrationLeaseRevoke,
} from '../../src/db-migration-leases/serve';
import { serveDeployToken, serveDeployTokenRevoke } from '../../src/deploy-tokens/serve';
import { serveGithubAppToken } from '../../src/github-app-tokens/serve';
import { DbMigrationLeaseDO } from '../../src/dos/DbMigrationLeaseDO';
import { DeployTokenDO, type DeployTokenMintRequest } from '../../src/dos/DeployTokenDO';
import { GithubAppTokenDO } from '../../src/dos/GithubAppTokenDO';
import {
  getBundleStub,
  getDbMigrationLeaseStub,
  getDeployTokenStub,
  getGithubAppTokenStub,
  getRefresherStub,
} from '../../src/dos/stubs';
import type { ManagerConfig } from '../../src/env';
import { GithubAppTokens } from '../../src/github/app-tokens';
import { handleRequest } from '../../src/http';
import { IdentityVerifier } from '../../src/identity/verify';
import { InfisicalClient } from '../../src/infisical/client';
import { loadPolicies } from '../../src/policy/load';
import { cloudflareDeployGrant } from '../../src/policy/schema';
import { checkAxiomZeroReads } from '../../src/secret-crud/axiom';
import type { MintAuthority } from '../../src/tokens/mint';
import { currentTraceContext, runWithTraceContext, type RpcTraceContext } from '../../src/trace';
import { installManager, secret, stubOfflineNetwork } from './manager';
import {
  resetBundleObject,
  resetDbMigrationLeaseObject,
  resetDeployTokenObject,
  resetGithubAppTokenObject,
  resetRefresherObject,
} from './reset';
import { servedPolicies } from '../fixtures/served-policies';
import { createProvider, signToken, type TestProvider } from './support';
import { config, env } from './test-env';

const FLY_ISSUER = 'https://oidc.fly.io/acme';
const FLY_ISSUER_BETA = 'https://oidc.fly.io/beta';
const VERCEL_ISSUER = 'https://oidc.vercel.com/acme';
const FLY_CLAIMS = {
  org_id: '1111',
  org_name: 'acme',
  app_id: '2222',
  app_name: 'fly-minter',
  machine_id: 'machine-1',
};
const FLY_CLAIMS_BETA = { ...FLY_CLAIMS, org_name: 'beta' };

const TRACEPARENT_A = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
const TRACESTATE_A = 'congo=t61rcWkgMzE';
const TRACE_A = { traceparent: TRACEPARENT_A, tracestate: TRACESTATE_A, traceId: '4'.repeat(32) };
const TRACEPARENT_B = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
const TRACESTATE_B = 'rojo=00f067aa0ba902b7';
const TRACE_B = { traceparent: TRACEPARENT_B, tracestate: TRACESTATE_B, traceId: '1'.repeat(32) };

const TRACE_SCOPES = {
  'aud-1': { scopes: ['aud-1:read'] },
  'aud-2': { scopes: ['aud-2:read'] },
};

const SYNTHETIC_CLOUDFLARE_SECRET = 'synthetic-cloudflare-value';
const SYNTHETIC_DB_SECRET = 'synthetic-db-value';

type CapturedRequest = {
  url: URL;
  headers: Headers;
  init: RequestInit;
};

function parseJsonBody(body: BodyInit | null | undefined): unknown {
  if (typeof body !== 'string') {
    throw new Error('expected string request body');
  }
  return JSON.parse(body);
}

function captured(input: RequestInfo | URL, init?: RequestInit): CapturedRequest {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return { url: new URL(raw), headers: new Headers(init?.headers), init: init ?? {} };
}

function authorityFor(org: 'acme' | 'beta' = 'acme'): MintAuthority {
  const policies = loadPolicies(
    {
      'fly-minter.yaml': `
workload: fly-minter
environments: [development]
identity:
  kind: fly-oidc
  org: ${org}
  orgId: '1111'
  app: fly-minter
  appId: '2222'
secrets: []
scopes: ['aud-1:read']
`,
      'vercel-web.yaml': `
workload: vercel-web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [production]
secrets: []
environmentGrants:
  production:
    scopes: ['aud-2:read']
`,
    },
    { scopeRegistry: TRACE_SCOPES }
  );
  return { policies, scopes: TRACE_SCOPES };
}

function providerFetch(providers: TestProvider[], calls: CapturedRequest[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = captured(input, init);
    calls.push(call);
    for (const provider of providers) {
      if (call.url.href === `${provider.issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: provider.issuer,
          jwks_uri: `${provider.issuer}/.well-known/jwks`,
        });
      }
      if (call.url.href === `${provider.issuer}/.well-known/jwks`) {
        return Response.json(provider.jwks);
      }
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

const MANAGER_CONFIG: ManagerConfig = {
  baseUrl: 'https://manager.sts-test.invalid',
  projectId: 'synthetic-project',
  environmentSlug: 'development',
  identityId: '00000000-0000-4000-8000-000000000001',
  login: {
    issuer: 'sts',
    audience: 'https://manager.sts-test.invalid/identities/00000000-0000-4000-8000-000000000001',
    subject: 'deploy-token',
  },
};

let flyProvider: TestProvider;
let flyBetaProvider: TestProvider;
let vercelProvider: TestProvider;

beforeAll(async () => {
  flyProvider = await createProvider(FLY_ISSUER, config.issuer);
  flyBetaProvider = await createProvider(FLY_ISSUER_BETA, config.issuer);
  vercelProvider = await createProvider(VERCEL_ISSUER, config.issuer);
});

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function postTokenWithHeaders(headers: Record<string, string>): Promise<{
  calls: CapturedRequest[];
  status: number;
}> {
  const calls: CapturedRequest[] = [];
  vi.stubGlobal('fetch', providerFetch([flyProvider], calls));
  const token = await signToken(flyProvider, FLY_CLAIMS);
  const response = await handleRequest(
    new Request(`${config.issuer}${STS_TOKEN_HTTP_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: '{}',
    }),
    env,
    createExecutionContext(),
    authorityFor()
  );
  await response.text();
  return { calls, status: response.status };
}

describe('inbound W3C trace context at handleRequest', () => {
  it('propagates valid traceparent and tracestate to identity-provider requests', async () => {
    const { calls, status } = await postTokenWithHeaders({
      traceparent: TRACEPARENT_A,
      tracestate: TRACESTATE_A,
    });
    expect(status).toBe(400);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_A);
      expect(call.headers.get('tracestate')).toBe(TRACESTATE_A);
      expect(call.init.redirect).toBe('manual');
    }
  });

  it('drops the entire trace context when traceparent is malformed', async () => {
    const { calls } = await postTokenWithHeaders({
      traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
      tracestate: TRACESTATE_A,
    });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBeNull();
      expect(call.headers.get('tracestate')).toBeNull();
    }
  });

  it('drops an oversized tracestate while preserving a valid traceparent', async () => {
    const { calls } = await postTokenWithHeaders({
      traceparent: TRACEPARENT_A,
      tracestate: 'a'.repeat(513),
    });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_A);
      expect(call.headers.get('tracestate')).toBeNull();
    }
  });

  it('sends no trace headers for untraced requests', async () => {
    const { calls } = await postTokenWithHeaders({});
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBeNull();
      expect(call.headers.get('tracestate')).toBeNull();
    }
  });

  it('isolates concurrent traced requests', async () => {
    const calls: CapturedRequest[] = [];
    const discoveryGate = Promise.withResolvers<void>();
    let discoveries = 0;
    const inner = providerFetch([flyProvider, flyBetaProvider], calls);
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveries += 1;
        if (discoveries === 2) discoveryGate.resolve();
        await discoveryGate.promise;
      }
      return await inner(input, init);
    }) as typeof fetch);

    const [tokenA, tokenB] = await Promise.all([
      signToken(flyProvider, FLY_CLAIMS),
      signToken(flyBetaProvider, FLY_CLAIMS_BETA),
    ]);
    const requestA = handleRequest(
      new Request(`${config.issuer}${STS_TOKEN_HTTP_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenA}`,
          'content-type': 'application/json',
          traceparent: TRACEPARENT_A,
          tracestate: TRACESTATE_A,
        },
        body: '{}',
      }),
      env,
      createExecutionContext(),
      authorityFor('acme')
    );
    const requestB = handleRequest(
      new Request(`${config.issuer}${STS_TOKEN_HTTP_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenB}`,
          'content-type': 'application/json',
          traceparent: TRACEPARENT_B,
          tracestate: TRACESTATE_B,
        },
        body: '{}',
      }),
      env,
      createExecutionContext(),
      authorityFor('beta')
    );
    const [responseA, responseB] = await Promise.all([requestA, requestB]);
    await Promise.all([responseA.text(), responseB.text()]);

    const acmeCalls = calls.filter(call => call.url.href.startsWith(FLY_ISSUER));
    const betaCalls = calls.filter(call => call.url.href.startsWith(FLY_ISSUER_BETA));
    expect(acmeCalls.length).toBeGreaterThan(0);
    expect(betaCalls.length).toBeGreaterThan(0);
    for (const call of acmeCalls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_A);
      expect(call.headers.get('tracestate')).toBe(TRACESTATE_A);
    }
    for (const call of betaCalls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_B);
      expect(call.headers.get('tracestate')).toBe(TRACESTATE_B);
    }
  });
});

describe('outbound HTTP trace propagation', () => {
  it('propagates to Vercel pinned JWKS fetches', async () => {
    const calls: CapturedRequest[] = [];
    const verifier = new IdentityVerifier({
      policies: authorityFor().policies.all(),
      environment: 'production',
      audience: config.issuer,
      fetch: providerFetch([vercelProvider], calls),
    });
    const token = await signToken(vercelProvider, {
      sub: 'owner:acme:project:acme-web:environment:production',
      owner: 'acme',
      owner_id: 'team_Acme1',
      project: 'acme-web',
      project_id: 'prj_Web1',
      environment: 'production',
      act: { iat: Math.floor(Date.now() / 1000) - 60, aud: 'https://vercel.com/acme' },
    });
    await runWithTraceContext(TRACE_A, () => verifier.verify(token));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.url.href).toBe(`${VERCEL_ISSUER}/.well-known/jwks`);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_A);
      expect(call.headers.get('tracestate')).toBe(TRACESTATE_A);
      expect(call.init.redirect).toBe('manual');
    }
  });

  it('propagates on manager login and folder reads while preserving headers', async () => {
    const calls: CapturedRequest[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = captured(input, init);
      calls.push(call);
      if (call.url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'synthetic-manager-value', expiresIn: 600 });
      }
      return Response.json({ secrets: [] }, { headers: { etag: '"folder-etag"' } });
    });
    const client = new InfisicalClient(MANAGER_CONFIG, async () => 'synthetic-login-jwt');
    const result = await runWithTraceContext(TRACE_A, () =>
      client.readFolder('/workloads', '"folder-etag"')
    );
    expect(result.status).toBe('fresh');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_A);
      expect(call.headers.get('tracestate')).toBe(TRACESTATE_A);
      expect(call.init.redirect).toBe('manual');
    }
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(calls[1]?.headers.get('authorization')).toBe('Bearer synthetic-manager-value');
    expect(calls[1]?.headers.get('if-none-match')).toBe('"folder-etag"');
  });

  it('propagates on Axiom APL queries while preserving auth and content type', async () => {
    const calls: CapturedRequest[] = [];
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const tabular = (field: string, value: unknown) =>
      JSON.stringify({
        status: { isPartial: false },
        tables: [{ name: '0', fields: [{ name: field }], columns: [[value]] }],
      });
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(captured(input, init));
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        apl?: unknown;
      };
      const apl = typeof body.apl === 'string' ? body.apl : '';
      let payload: string;
      if (apl.includes('summarize signals')) payload = tabular('signals', 0);
      else if (apl.includes('fresh_clean_sweeps')) payload = tabular('fresh_clean_sweeps', 1);
      else if (apl.includes('summarize reads')) payload = tabular('reads', 0);
      else payload = tabular('latest', new Date(now - 60_000).toISOString());
      return new Response(payload, { status: 200 });
    }) as typeof fetch;

    const result = await runWithTraceContext(TRACE_A, () =>
      checkAxiomZeroReads({
        endpoint: 'https://axiom.sts-test.invalid/v1/query/_apl',
        token: 'synthetic-axiom-token',
        folder: '/shared',
        key: 'APP_SECRET',
        stsEnvironment: 'development',
        fetcher,
        now,
      })
    );
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.headers.get('traceparent')).toBe(TRACEPARENT_A);
      expect(call.headers.get('tracestate')).toBe(TRACESTATE_A);
      expect(call.headers.get('authorization')).toBe('Bearer synthetic-axiom-token');
      expect(call.headers.get('content-type')).toBe('application/json');
    }
  });

  it('propagates on Cloudflare API calls while preserving auth and redirect mode', async () => {
    const calls: CapturedRequest[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(captured(input, init));
      return new Response('upstream failed', { status: 500 });
    });
    const tokens = new CloudflareTokens('0123456789abcdef0123456789abcdef');
    const result = await runWithTraceContext(TRACE_A, () =>
      tokens.create('synthetic-credential', {
        name: 'synthetic-deploy-token',
        policies: [],
        notBefore: 1_700_000_000_000,
        expiresAt: 1_700_003_600_000,
      })
    );
    expect(result.status).toBe('unknown');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get('traceparent')).toBe(TRACEPARENT_A);
    expect(calls[0]?.headers.get('tracestate')).toBe(TRACESTATE_A);
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer synthetic-credential');
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it('propagates on GitHub App API calls while preserving auth and headers', async () => {
    const calls: CapturedRequest[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(captured(input, init));
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const tokens = new GithubAppTokens('https://api.github.com', fetchImpl);
    const result = await runWithTraceContext(TRACE_A, () =>
      tokens.installation('synthetic-app-jwt', 'Kilo-Org', 'kilo-maintainer')
    );
    expect(result).toMatchObject({ status: 'not_configured', httpStatus: 404 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get('traceparent')).toBe(TRACEPARENT_A);
    expect(calls[0]?.headers.get('tracestate')).toBe(TRACESTATE_A);
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer synthetic-app-jwt');
    expect(calls[0]?.headers.get('user-agent')).toBe('kilo-sts');
    expect(calls[0]?.init.redirect).toBe('manual');
  });
});

const DEPLOY_WORKLOAD = 'ci-trace-deploy';
const GITHUB_WORKLOAD = 'ci-trace-gh';
const DB_WORKLOAD = 'ci-trace-db';
const DEPLOY_WORKFLOW = 'acme/trace-deploy/.github/workflows/deploy.yml@refs/heads/main';
const GITHUB_WORKFLOW = 'acme/trace-gh/.github/workflows/deploy.yml@refs/heads/main';
const DB_WORKFLOW = 'acme/trace-db/.github/workflows/deploy.yml@refs/heads/main';
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const DEPLOY_GROUP = { id: '1'.repeat(32), name: 'D1 Write', scope: 'account' as const };
const DEPLOY_PINS: CloudflareDeployPins = {
  forbiddenGroupIds: ['f'.repeat(32)],
  allowedGroups: [DEPLOY_GROUP],
  allowedZones: { development: [], production: [] },
  namedZones: {},
  scriptsWriteGroupId: '2'.repeat(32),
  perWorkerScriptsGroup: { id: '3'.repeat(32), name: 'Individual Workers Editor' },
  reservedScriptTags: { ['4'.repeat(32)]: { script: 'reserved', ownerWorkload: 'trace-reserved' } },
};

const TRACE_POLICIES = loadPolicies(
  {
    [`${DEPLOY_WORKLOAD}.yaml`]: `
workload: ${DEPLOY_WORKLOAD}
environments: [development]
identity:
  kind: github-oidc
  repository: acme/trace-deploy
  repositoryId: '101'
  repositoryOwnerId: '201'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${DEPLOY_WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: trace-deploy
    permissionGroups:
      - { id: '${DEPLOY_GROUP.id}', name: D1 Write, scope: account }
    intendedScripts: []
    intendedRoutes: []
    maxActive: 3
    maxPerHour: 10
`,
    [`${GITHUB_WORKLOAD}.yaml`]: `
workload: ${GITHUB_WORKLOAD}
environments: [development]
identity:
  kind: github-oidc
  repository: acme/trace-gh
  repositoryId: '102'
  repositoryOwnerId: '201'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${GITHUB_WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions:
      contents: read
      members: read
    maxPerHour: 10
`,
    [`${DB_WORKLOAD}.yaml`]: `
workload: ${DB_WORKLOAD}
environments: [development]
identity:
  kind: github-oidc
  repository: acme/trace-db
  repositoryId: '103'
  repositoryOwnerId: '201'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${DB_WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: db-migration-lease
    target: app
    ttlSeconds: 900
    maxPerRun: 2
    maxPerHour: 4
`,
  },
  { cloudflareDeployPins: DEPLOY_PINS }
);

function mustGrant<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`missing trace fixture ${name} grant`);
  return value;
}

const deployPolicy = TRACE_POLICIES.get('development', DEPLOY_WORKLOAD);
if (deployPolicy === null) throw new Error(`missing ${DEPLOY_WORKLOAD} policy`);
const DEPLOY_GRANT = mustGrant(cloudflareDeployGrant(deployPolicy), 'deploy');

const TRACE_CALLER = {
  workload: DEPLOY_WORKLOAD,
  identity: 'github',
  channel: 'http',
  run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '101' },
} as const;

function deployMintRequest(runId = '101'): DeployTokenMintRequest {
  return {
    environment: config.environment,
    caller: { ...TRACE_CALLER, run: { ...TRACE_CALLER.run, runId } },
    grant: DEPLOY_GRANT,
    requestedAt: Date.now(),
  };
}

const TRACE_HEADER_CASES = {
  valid: { traceparent: TRACEPARENT_A, tracestate: TRACESTATE_A },
  badTraceparent: {
    traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`,
    tracestate: TRACESTATE_A,
  },
  oversizedTracestate: { traceparent: TRACEPARENT_A, tracestate: 'a'.repeat(513) },
  malformedTracestate: { traceparent: TRACEPARENT_A, tracestate: 'evil=1\r\nX-Injected: yes' },
} satisfies Record<string, RpcTraceContext>;

function expectTrace(
  headers: Headers,
  expected: { traceparent: string | null; tracestate: string | null }
) {
  expect(headers.get('traceparent')).toBe(expected.traceparent);
  expect(headers.get('tracestate')).toBe(expected.tracestate);
}

type DeployFetch = { calls: CapturedRequest[] };

function installDeployFetch(options?: { delayMs?: number }): DeployFetch {
  const calls: CapturedRequest[] = [];
  let serial = 0;
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = captured(input, init);
    if (options?.delayMs !== undefined) await scheduler.wait(options.delayMs);
    calls.push(call);
    const url = call.url;
    const method = call.init.method ?? 'GET';
    if (url.origin === config.manager.baseUrl) {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'synthetic-manager-value', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            {
              id: 'minting-id',
              secretKey: CLOUDFLARE_MINTING_TOKEN_SECRET,
              secretValue: SYNTHETIC_CLOUDFLARE_SECRET,
              version: 1,
              type: 'shared',
              secretPath: MINTING_FOLDER,
              secretValueHidden: false,
            },
          ],
          imports: [],
        });
      }
      return new Response('not found', { status: 404 });
    }
    if (url.origin === 'https://api.cloudflare.com') {
      const path = url.pathname.replace('/client/v4', '');
      const tokensPath = `/accounts/${ACCOUNT_ID}/tokens`;
      if (method === 'POST' && path === tokensPath) {
        serial += 1;
        const body = parseJsonBody(init?.body) as {
          name: string;
          expires_on: string;
          policies: {
            effect: string;
            permission_groups: { id: string; name?: string }[];
            resources: Record<string, string | Record<string, string>>;
          }[];
        };
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: {
            id: serial.toString(16).padStart(32, 'a'),
            name: body.name,
            status: 'active',
            expires_on: body.expires_on,
            policies: body.policies.map(policy => ({
              id: 'b'.repeat(32),
              effect: policy.effect,
              permission_groups: policy.permission_groups.map(group => ({
                ...group,
                name: DEPLOY_GROUP.name,
              })),
              resources: policy.resources,
            })),
            value: `synthetic-cloudflare-value-${serial}`,
          },
        });
      }
      if (method === 'DELETE' && path.startsWith(`${tokensPath}/`)) {
        return Response.json({ success: true, result: { id: path.split('/').pop() } });
      }
      return new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch);
  return { calls };
}

function installGithubFetch(calls: CapturedRequest[], keyPem: string): void {
  let serial = 0;
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = captured(input, init);
    calls.push(call);
    const url = call.url;
    const method = call.init.method ?? 'GET';
    if (url.origin === config.manager.baseUrl) {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'synthetic-manager-value', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            {
              id: 'app-key-id',
              secretKey: GITHUB_APP_PRIVATE_KEY_SECRET,
              secretValue: keyPem,
              version: 1,
              type: 'shared',
              secretPath: MINTING_FOLDER,
              secretValueHidden: false,
            },
          ],
          imports: [],
        });
      }
      return new Response('not found', { status: 404 });
    }
    if (url.origin === 'https://api.github.com') {
      if (method === 'GET' && url.pathname === '/orgs/Kilo-Org/installation') {
        return Response.json({
          id: 77,
          app_slug: 'kilo-maintainer',
          account: { login: 'Kilo-Org' },
        });
      }
      if (method === 'POST' && url.pathname === '/app/installations/77/access_tokens') {
        serial += 1;
        const body = parseJsonBody(init?.body) as {
          permissions: Record<string, string>;
        };
        const installationValue = `synthetic-github-value-${serial}`;
        return Response.json({
          token: installationValue,
          expires_at: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          permissions: { ...body.permissions, metadata: 'read' },
          repositories: [{ id: 1, full_name: 'Kilo-Org/widgets' }],
          repository_selection: 'selected',
        });
      }
      return new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch);
}

function installDbFetch(calls: CapturedRequest[]): void {
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = captured(input, init);
    calls.push(call);
    const url = call.url;
    if (url.origin === config.manager.baseUrl) {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'synthetic-manager-value', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            {
              id: 'synthetic-db-id',
              secretKey: DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
              secretValue: SYNTHETIC_DB_SECRET,
              version: 1,
              type: 'shared',
              secretPath: MINTING_FOLDER,
              secretValueHidden: false,
            },
          ],
          imports: [],
        });
      }
      return new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch);
}

describe('Durable Object RPC trace propagation', () => {
  let keyPem: string;
  let originalPostgresClient: DbMigrationPostgresClient;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    keyPem = await exportPKCS8(pair.privateKey);
    originalPostgresClient = DbMigrationLeaseDO.postgresClient;
    DeployTokenDO.cloudflareDeployPins = DEPLOY_PINS;
    DeployTokenDO.policyIndexOverride = TRACE_POLICIES;
    GithubAppTokenDO.policyIndexOverride = TRACE_POLICIES;
    DbMigrationLeaseDO.policyIndexOverride = TRACE_POLICIES;
  });

  afterAll(() => {
    DbMigrationLeaseDO.postgresClient = originalPostgresClient;
    DeployTokenDO.cloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS;
    DeployTokenDO.policyIndexOverride = null;
    GithubAppTokenDO.policyIndexOverride = null;
    DbMigrationLeaseDO.policyIndexOverride = null;
  });

  it('propagates trace context across DeployTokenDO mint and revoke RPCs', async () => {
    const stub = getDeployTokenStub(env, config);
    await resetDeployTokenObject(stub);
    const { calls } = installDeployFetch();
    const caller = {
      workload: DEPLOY_WORKLOAD,
      identity: 'github',
      run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '101' },
      claims: {},
    };

    const minted = await runWithTraceContext(TRACE_A, () =>
      serveDeployToken(env, config, {
        caller,
        request: {},
        policies: TRACE_POLICIES,
        waitUntil: () => undefined,
      })
    );
    expect(minted.status).toBe('ok');
    if (minted.status !== 'ok') return;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, {
        traceparent: TRACEPARENT_A,
        tracestate: TRACESTATE_A,
      });
    }

    calls.length = 0;
    const revoked = await runWithTraceContext(TRACE_B, () =>
      serveDeployTokenRevoke(env, config, {
        caller,
        request: { tokenId: minted.tokenId },
        waitUntil: () => undefined,
      })
    );
    expect(revoked).toEqual({ status: 'revoked', tokenId: minted.tokenId });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, {
        traceparent: TRACEPARENT_B,
        tracestate: TRACESTATE_B,
      });
    }
  });

  it('propagates trace context across GithubAppTokenDO mint RPCs', async () => {
    const stub = getGithubAppTokenStub(env, config);
    await resetGithubAppTokenObject(stub);
    const calls: CapturedRequest[] = [];
    installGithubFetch(calls, keyPem);

    const minted = await runWithTraceContext(TRACE_A, () =>
      serveGithubAppToken(env, config, {
        caller: {
          workload: GITHUB_WORKLOAD,
          identity: 'github',
          run: { jobWorkflowRef: GITHUB_WORKFLOW, runId: '501' },
          claims: {},
        },
        request: {
          repositories: ['Kilo-Org/widgets'],
          permissions: { contents: 'read' },
        },
        policies: TRACE_POLICIES,
        waitUntil: () => undefined,
      })
    );
    expect(minted.status).toBe('ok');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, {
        traceparent: TRACEPARENT_A,
        tracestate: TRACESTATE_A,
      });
    }
  });

  it('propagates trace context across DbMigrationLeaseDO issue and revoke RPCs', async () => {
    const stub = getDbMigrationLeaseStub(env, config);
    await resetDbMigrationLeaseObject(stub);
    const created: unknown[] = [];
    const dropped: string[] = [];
    const droppedTraces: ReturnType<typeof currentTraceContext>[] = [];
    DbMigrationLeaseDO.postgresClient = {
      async createLease(_connection, params) {
        created.push(params);
        return { status: 'ok' as const };
      },
      async dropLease(_connection, roleName) {
        dropped.push(roleName);
        droppedTraces.push(currentTraceContext());
        return { status: 'dropped' as const };
      },
    };
    const calls: CapturedRequest[] = [];
    installDbFetch(calls);
    const caller = {
      workload: DB_WORKLOAD,
      identity: 'github',
      run: { jobWorkflowRef: DB_WORKFLOW, runId: '601', runAttempt: '1' },
      claims: {},
    };

    const issued = await runWithTraceContext(TRACE_A, () =>
      serveDbMigrationLease(env, config, {
        caller,
        request: {},
        policies: TRACE_POLICIES,
        waitUntil: () => undefined,
      })
    );
    expect(issued.status).toBe('ok');
    if (issued.status !== 'ok') return;
    expect(created).toHaveLength(1);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, {
        traceparent: TRACEPARENT_A,
        tracestate: TRACESTATE_A,
      });
    }

    calls.length = 0;
    const revoked = await runWithTraceContext(TRACE_B, () =>
      serveDbMigrationLeaseRevoke(env, config, {
        caller,
        request: { leaseId: issued.leaseId },
        waitUntil: () => undefined,
      })
    );
    expect(revoked).toEqual({ status: 'revoked', leaseId: issued.leaseId });
    expect(dropped).toHaveLength(1);
    expect(droppedTraces).toEqual([TRACE_B]);
  });

  it('propagates trace context from BundleDO.getBundle to RefresherDO.buildBundleV2', async () => {
    stubOfflineNetwork();
    await resetRefresherObject(getRefresherStub(env, config));
    await resetBundleObject(getBundleStub(env, config, 'o11y'));
    const manager = installManager({
      secrets: [
        secret('/workloads/o11y', 'O11Y_SLACK_WEBHOOK_PAGE', 'page'),
        secret('/workloads/o11y', 'O11Y_SLACK_WEBHOOK_TICKET', 'ticket'),
        secret('/workloads/o11y', 'O11Y_CF_CONTAINERS_API_TOKEN', 'containers'),
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae'),
        secret('/shared', 'O11Y_SLACK_WEBHOOK_PAGE', 'shared-page'),
        secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'shared-ticket'),
      ],
    });
    const calls: CapturedRequest[] = [];
    const managerFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(captured(input, init));
      return await managerFetch(input, init);
    }) as typeof fetch);

    const bundleOptions = { channel: 'http' as const, policies: servedPolicies };
    const result = await runWithTraceContext(TRACE_A, () =>
      serveBundle(env, config, 'o11y', {}, bundleOptions)
    );
    expect(result.status).toBe('ok');
    expect(manager.reads.length).toBeGreaterThan(0);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, {
        traceparent: TRACEPARENT_A,
        tracestate: TRACESTATE_A,
      });
      expect(call.init.redirect).toBe('manual');
    }
  });

  it('drops the entire trace context on malformed traceparent carriers', async () => {
    let stub = getDeployTokenStub(env, config);
    const malformed: RpcTraceContext[] = [
      { traceparent: `ff-${'4'.repeat(32)}-${'5'.repeat(16)}-01`, tracestate: TRACESTATE_A },
      { traceparent: `00-${'0'.repeat(32)}-${'5'.repeat(16)}-01`, tracestate: TRACESTATE_A },
      { traceparent: `00-${'4'.repeat(32)}-${'0'.repeat(16)}-01`, tracestate: TRACESTATE_A },
      { traceparent: `00-${'A'.repeat(32)}-${'5'.repeat(16)}-01`, tracestate: TRACESTATE_A },
      { traceparent: `00-${'4'.repeat(30)}-${'5'.repeat(16)}-01`, tracestate: TRACESTATE_A },
    ];
    for (const carrier of malformed) {
      await resetDeployTokenObject(stub);
      stub = getDeployTokenStub(env, config);
      const { calls } = installDeployFetch();
      const result = await stub.mint(deployMintRequest(), undefined, carrier);
      expect(result.status).toBe('minted');
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expectTrace(call.headers, { traceparent: null, tracestate: null });
      }
    }
    await resetDeployTokenObject(stub);
    stub = getDeployTokenStub(env, config);
    const { calls } = installDeployFetch();
    const result = await stub.mint(
      deployMintRequest(),
      undefined,
      'not-an-object' as unknown as RpcTraceContext
    );
    expect(result.status).toBe('minted');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, { traceparent: null, tracestate: null });
    }
  });

  it.each(['oversizedTracestate', 'malformedTracestate'] as const)(
    'drops an invalid tracestate but preserves a valid traceparent (%s)',
    async name => {
      let stub = getDeployTokenStub(env, config);
      await resetDeployTokenObject(stub);
      stub = getDeployTokenStub(env, config);
      const { calls } = installDeployFetch();
      const result = await stub.mint(deployMintRequest(), undefined, TRACE_HEADER_CASES[name]);
      expect(result.status).toBe('minted');
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expectTrace(call.headers, { traceparent: TRACEPARENT_A, tracestate: null });
      }
    }
  );

  it('does not inherit stale or ambient trace context on untraced RPC calls', async () => {
    let stub = getDeployTokenStub(env, config);
    await resetDeployTokenObject(stub);
    stub = getDeployTokenStub(env, config);
    const { calls } = installDeployFetch();
    expect(
      (await stub.mint(deployMintRequest('101'), undefined, TRACE_HEADER_CASES.valid)).status
    ).toBe('minted');
    calls.length = 0;
    const untraced = await runWithTraceContext(TRACE_A, () =>
      stub.mint(deployMintRequest('102'), undefined, undefined)
    );
    expect(untraced.status).toBe('minted');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expectTrace(call.headers, { traceparent: null, tracestate: null });
    }
  });

  it('isolates trace context across concurrent DO RPC calls', async () => {
    let stub = getDeployTokenStub(env, config);
    await resetDeployTokenObject(stub);
    stub = getDeployTokenStub(env, config);
    const { calls } = installDeployFetch({ delayMs: 5 });

    const [first, second] = await Promise.all([
      stub.mint(deployMintRequest('201'), undefined, {
        traceparent: TRACEPARENT_A,
        tracestate: TRACESTATE_A,
      }),
      stub.mint(deployMintRequest('202'), undefined, {
        traceparent: TRACEPARENT_B,
        tracestate: TRACESTATE_B,
      }),
    ]);
    expect(first.status).toBe('minted');
    expect(second.status).toBe('minted');
    const creates = calls.filter(
      call =>
        call.url.origin === 'https://api.cloudflare.com' &&
        call.url.pathname.endsWith('/tokens') &&
        call.init.method === 'POST'
    );
    expect(creates).toHaveLength(2);
    const seen = new Set<string>();
    for (const call of creates) {
      const body = parseJsonBody(call.init.body) as { name: string };
      const isFirst = body.name.includes('-201-');
      const isSecond = body.name.includes('-202-');
      expect(isFirst || isSecond).toBe(true);
      expectTrace(
        call.headers,
        isFirst
          ? { traceparent: TRACEPARENT_A, tracestate: TRACESTATE_A }
          : { traceparent: TRACEPARENT_B, tracestate: TRACESTATE_B }
      );
      seen.add(isFirst ? 'first' : 'second');
    }
    expect(seen).toEqual(new Set(['first', 'second']));
    for (const call of calls) {
      expect([TRACEPARENT_A, TRACEPARENT_B]).toContain(call.headers.get('traceparent'));
    }
  });
});
