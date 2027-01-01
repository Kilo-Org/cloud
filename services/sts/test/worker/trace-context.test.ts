import { createExecutionContext } from 'cloudflare:test';
import { STS_TOKEN_HTTP_PATH } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudflareTokens } from '../../src/cloudflare/client';
import type { ManagerConfig } from '../../src/env';
import { GithubAppTokens } from '../../src/github/app-tokens';
import { handleRequest } from '../../src/http';
import { IdentityVerifier } from '../../src/identity/verify';
import { InfisicalClient } from '../../src/infisical/client';
import { loadPolicies } from '../../src/policy/load';
import { checkAxiomZeroReads } from '../../src/secret-crud/axiom';
import type { MintAuthority } from '../../src/tokens/mint';
import { runWithTraceContext } from '../../src/trace';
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

const TRACE_SCOPES = {
  'aud-1': { scopes: ['aud-1:read'] },
  'aud-2': { scopes: ['aud-2:read'] },
};

type CapturedRequest = {
  url: URL;
  headers: Headers;
  init: RequestInit;
};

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
        return Response.json({ accessToken: 'synthetic-manager-token', expiresIn: 600 });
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
    expect(calls[1]?.headers.get('authorization')).toBe('Bearer synthetic-manager-token');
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
