import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_BUNDLE_HTTP_PATH,
  STS_BOUNCER_DECIDE,
  STS_BOUNCER_SIGNUP_DECIDE,
  STS_BOUNCER_USAGE_WRITE,
  STS_DENIED_PROBE,
  type STS_ENVIRONMENTS,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_SCOPE_REGISTRY,
  type BundleResult,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TOKEN_SIGNER_RETRY_AFTER_SECONDS } from '../../src/constants';
import { getBundleStub } from '../../src/dos/stubs';
import type { TokenSignerDO, TokenSignRequest, TokenSignResult } from '../../src/dos/TokenSignerDO';
import { handleRequest } from '../../src/http';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import {
  defaultMintAuthority,
  serveMint,
  type MintAuthority,
  type MintCaller,
} from '../../src/tokens/mint';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env } from './test-env';
import {
  SENDERS,
  SHARDS,
  flushedDenials,
  issuedRows,
  mintAsShipped,
  refusalReason,
  waitUntil,
} from './mint-support';

/**
 * Team kilocode's slug issuer, which every shipped Vercel policy names. One key for the file: STS's
 * isolate keeps the verifier, and its key set, per policy index.
 */
let kilocode: TestProvider;

beforeAll(async () => {
  kilocode = await createProvider('https://oidc.vercel.com/kilocode', config.issuer);
});

const WEB_PROJECT_ID = 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR';
const WEB_STAGING_ID = 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b';

async function kilocodeToken(
  project: string,
  projectId: string,
  customEnvironmentId?: string
): Promise<string> {
  const environment = customEnvironmentId === undefined ? 'preview' : 'staging';
  const issuedAt = Math.floor(Date.now() / 1000);
  return await signToken(
    kilocode,
    {
      sub: `owner:kilocode:project:${project}:environment:${environment}`,
      owner: 'kilocode',
      owner_id: 'team_ItxRShuUkJaEd9GmXMEEgunb',
      project,
      project_id: projectId,
      environment,
      ...(customEnvironmentId === undefined ? {} : { custom_environment_id: customEnvironmentId }),
      act: { iat: issuedAt - 60, aud: 'https://vercel.com/kilocode' },
    },
    { issuedAt, expiresAt: issuedAt + 3600 }
  );
}

/** `POST /v1/token` with a provider token, under the shipped policies and registry. */
async function postShipped(token: string, request: MintRequest): Promise<Response> {
  vi.stubGlobal('fetch', providerFetch([kilocode]).fetch);
  const ctx = { waitUntil, passThroughOnException: () => undefined, props: {} };
  return await handleRequest(
    new Request(`${config.issuer}/v1/token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
    }),
    env,
    ctx as unknown as ExecutionContext,
    defaultMintAuthority
  );
}

describe('UTS grants of the shipped web policy', () => {
  const UTS_GRANTS = [
    { audience: 'uts-feed', scope: 'uts-feed:revocation.read' },
    { audience: 'uts', scope: 'uts:subjects.revoke' },
    { audience: 'uts', scope: 'uts:authority.sync' },
    { audience: 'uts', scope: 'uts:browser-sessions.end' },
    { audience: 'uts', scope: 'uts:device-sessions.end' },
    { audience: 'uts', scope: 'uts:accounts.guided.start' },
    { audience: 'uts', scope: 'uts:accounts.guided.claim' },
    { audience: 'uts', scope: 'uts:accounts.guided.resume' },
    { audience: 'uts', scope: 'uts:api-credentials.revoke' },
  ];
  const web: MintCaller = {
    channel: 'http',
    workload: 'web',
    identity: 'vercel',
    attestationExp: null,
    claims: { provider: 'vercel' },
  };

  it.each(UTS_GRANTS)(
    'allows only the shipped grants among these Web requests for $scope',
    async entry => {
      const request = { tokens: [entry] };
      const staging = await serveMint(env, config, {
        caller: web,
        request,
        waitUntil,
        authority: defaultMintAuthority,
      });
      const retired = entry.scope.startsWith('uts:accounts.guided.');
      const production = await mintAsShipped('production', 'web', entry);
      if (retired) {
        const denied = {
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason: 'unknown_scope' }],
        };
        expect(staging).toEqual(denied);
        expect(production).toEqual(denied);
      } else {
        expect(staging).toMatchObject({ status: 'ok', tokens: [{ status: 'issued', ...entry }] });
        expect(production).toEqual({
          status: 'unavailable',
          retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
        });
      }
    }
  );

  it('issues a custom-staging web function the UTS feed over HTTP', async () => {
    const response = await postShipped(
      await kilocodeToken('kilocode-app', WEB_PROJECT_ID, WEB_STAGING_ID),
      { tokens: [UTS_GRANTS[0]] }
    );
    expect(response.status).toBe(200);
    const result = await response.json<MintResult>();
    if (result.status !== 'ok' || result.tokens[0].status !== 'issued') {
      throw new Error(`expected an issued token, got ${JSON.stringify(result)}`);
    }
    expect(decodeJwt(result.tokens[0].token)).toMatchObject({
      sub: 'service:web',
      env: 'staging',
      aud: 'uts-feed',
      scope: 'uts-feed:revocation.read',
    });
  });

  it('requires the web deployment target on the mint and bundle routes', async () => {
    const stub = getBundleStub(env, config, 'web');
    await stub.putBundleV2({
      workload: 'web',
      secrets: {
        UTS_KILO_WEB_CLIENT_KEY: { value: 'fixture-value', version: 1, id: 'fixture-id' },
      },
      missing: [],
      policyHash: await policyIndex.workloadHash('staging', 'web'),
      fetchedAt: new Date().toISOString(),
      stale: false,
      generation: 1,
    });
    const preview = await kilocodeToken('kilocode-app', WEB_PROJECT_ID);
    const mint = await postShipped(preview, { tokens: [UTS_GRANTS[0]] });
    expect(mint.status).toBe(401);
    expect(await mint.json()).toEqual({ status: 'identity_rejected' });
    expect(await issuedRows()).toEqual([]);
    const ctx = { waitUntil, passThroughOnException: () => undefined, props: {} };
    const bundle = (token: string) =>
      handleRequest(
        new Request(`${config.issuer}${STS_BUNDLE_HTTP_PATH}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: '{}',
        }),
        env,
        ctx as unknown as ExecutionContext,
        defaultMintAuthority
      );
    const denied = await bundle(preview);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
    const granted = await bundle(
      await kilocodeToken('kilocode-app', WEB_PROJECT_ID, WEB_STAGING_ID)
    );
    expect(granted.status).toBe(200);
    expect(await granted.json<BundleResult>()).toMatchObject({
      status: 'ok',
      secrets: { UTS_KILO_WEB_CLIENT_KEY: { version: 1 } },
    });
  });
});

describe('UTS account grants of the shipped web policy (D151)', () => {
  const ACCOUNT_GRANTS = [STS_UTS_ACCOUNTS_IMPORT, STS_UTS_ACCOUNTS_READ];
  const web: MintCaller = {
    channel: 'http',
    workload: 'web',
    identity: 'vercel',
    attestationExp: null,
    claims: { provider: 'vercel' },
  };

  async function mint(
    environment: (typeof STS_ENVIRONMENTS)[number],
    caller: MintCaller,
    entry: { audience: string; scope: string }
  ) {
    return await serveMint(
      env,
      { ...config, environment },
      { caller, request: { tokens: [entry] }, waitUntil, authority: defaultMintAuthority }
    );
  }

  it.each(ACCOUNT_GRANTS)('lets web mint $scope in production', async entry => {
    // The policy admits the token, so the mint reaches the token signer. The test Worker's signers
    // belong to staging and refuse a production request, so the answer is `unavailable`, never a
    // denial.
    expect(await mint('production', web, entry)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it.each(ACCOUNT_GRANTS)('lets web mint $scope in staging', async entry => {
    expect(await mint('staging', web, entry)).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'issued', ...entry }],
    });
  });

  it('denies the account scopes to the other workload holding the uts audience', async () => {
    // bouncer-watch holds the uts audience for its bot-token mint alone.
    const watch: MintCaller = {
      channel: 'http',
      workload: 'bouncer-watch',
      identity: 'worker-binding',
      attestationExp: null,
      claims: {},
    };
    for (const entry of ACCOUNT_GRANTS) {
      expect(await mint('production', watch, entry)).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'scope_not_allowed' }],
      });
    }
  });

  it.each(ACCOUNT_GRANTS)(
    'denies a kilocode-app preview function $scope over HTTP',
    async entry => {
      // A preview function has no deployment target, and the mint route refuses it before policy.
      const response = await postShipped(await kilocodeToken('kilocode-app', WEB_PROJECT_ID), {
        tokens: [entry],
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ status: 'identity_rejected' });
      expect(await issuedRows()).toEqual([]);
    }
  );

  it('refuses one request naming the same audience twice, so no token carries two scopes', async () => {
    const response = await postShipped(
      await kilocodeToken('kilocode-app', WEB_PROJECT_ID, WEB_STAGING_ID),
      { tokens: ACCOUNT_GRANTS }
    );
    // Both entries name the same audience, which the request schema refuses whole.
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: 'invalid_request' });
  });

  it('hands each account scope to the signer as its own one-scope token', async () => {
    const signed: Array<Parameters<TokenSignerDO['mint']>[0]> = [];
    const spy = vi.spyOn(env.STS_TOKEN_SIGNER_DO, 'getByName').mockImplementation(
      name =>
        ({
          id: env.STS_TOKEN_SIGNER_DO.idFromName(name),
          mint: async (request: Parameters<TokenSignerDO['mint']>[0]) => {
            signed.push(request);
            return { status: 'unavailable' };
          },
        }) as unknown as DurableObjectStub<TokenSignerDO>
    );
    try {
      // Both scopes share the uts audience, so each is its own mint request.
      for (const entry of ACCOUNT_GRANTS) {
        await mint('production', web, entry);
      }
    } finally {
      spy.mockRestore();
    }
    expect(signed).toEqual(
      ACCOUNT_GRANTS.map(entry =>
        expect.objectContaining({
          environment: 'production',
          workload: 'web',
          request: { tokens: [{ audience: entry.audience, scope: entry.scope }] },
        })
      )
    );
  });
});

describe('UTS bot work-grant scopes of the shipped web policy', () => {
  const WORK_GRANT_SCOPES = ['uts:token-exchange', 'uts:work-grant.revoke'];

  it.each(WORK_GRANT_SCOPES)('lets web mint $scope in production', async scope => {
    // The policy admits the token, so the mint reaches the token signer. The test Worker's signers
    // belong to staging and refuse a production request, so the answer is `unavailable`, never a
    // denial.
    expect(await mintAsShipped('production', 'web', { audience: 'uts', scope })).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it.each(WORK_GRANT_SCOPES)(
    'bounds $scope by workload, audience and environment',
    async scope => {
      const entry = { audience: 'uts', scope };
      // The scope is registered under `uts` alone, so another audience cannot carry it.
      expect(await mintAsShipped('production', 'web', { audience: 'uts-feed', scope })).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', audience: 'uts-feed', scope, reason: 'unknown_scope' }],
      });
      // Staging Web holds the uts audience but neither bot grant: both are production only.
      expect(await mintAsShipped('staging', 'web', entry)).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'scope_not_allowed' }],
      });
      // Another workload with the uts audience is refused the scope, and a workload without that
      // audience is refused the audience.
      for (const [workload, reason] of [
        ['ai-gateway', 'scope_not_allowed'],
        ['container-usage-meter', 'audience_not_allowed'],
      ] as const) {
        expect(await mintAsShipped('production', workload, entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
      expect(await issuedRows()).toEqual([]);
    }
  );
});

describe('UTS sandbox scopes of a policy that grants them', () => {
  const SANDBOX_SCOPES = [STS_UTS_SANDBOX_GRANT_ISSUE, STS_UTS_SANDBOX_TOKEN_MINT];
  const SANDBOX_POLICY = `
workload: cloud-agent-next
environments: [staging]
identity:
  kind: worker-binding
secrets: []
audiences: [uts]
scopes: ['uts:sandbox-grant.issue', 'uts:sandbox-token.mint']
`;
  const OTHER_POLICY = `
workload: web
environments: [staging]
identity:
  kind: worker-binding
secrets: []
audiences: [uts]
scopes: ['uts:accounts.read']
`;
  /**
   * The real policy loader and checked scope registry, with a test policy. No shipped policy
   * grants either scope, so a deployed mint refuses them until a grant is added.
   */
  const authority: MintAuthority = {
    scopes: STS_SCOPE_REGISTRY,
    policies: loadPolicies(
      { 'cloud-agent-next.yaml': SANDBOX_POLICY, 'web.yaml': OTHER_POLICY },
      { scopeRegistry: STS_SCOPE_REGISTRY }
    ),
  };
  const caller: MintCaller = {
    channel: 'http',
    workload: 'cloud-agent-next',
    identity: 'worker-binding',
    attestationExp: null,
    claims: {},
  };

  it.each(SANDBOX_SCOPES)('mints $scope for the workload its policy grants', async entry => {
    const result = await serveMint(
      env,
      { ...config, environment: 'staging' },
      { caller, request: { tokens: [entry] }, waitUntil, authority }
    );
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    const token = result.tokens[0];
    if (token.status !== 'issued') throw new Error(`expected issued, got ${token.status}`);
    expect(decodeJwt(token.token)).toMatchObject({ aud: 'uts', scope: entry.scope });
  });

  it('denies both scopes to another workload', async () => {
    const other: MintCaller = { ...caller, workload: 'web' };
    for (const entry of SANDBOX_SCOPES) {
      const result = await serveMint(
        env,
        { ...config, environment: 'staging' },
        { caller: other, request: { tokens: [entry] }, waitUntil, authority }
      );
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
      expect(result.tokens[0]).toMatchObject({ status: 'denied', reason: 'scope_not_allowed' });
    }
  });
});

/**
 * The test Worker's signer objects belong to staging and refuse a production request.
 * Stand in for production shards while exercising the shipped policy and mint handler.
 */
function productionSigner(): { requests: TokenSignRequest[]; lookups: string[] } {
  const requests: TokenSignRequest[] = [];
  const lookups: string[] = [];
  const shardNames = new Set(SHARDS.map(shard => `production:${shard}`));
  vi.spyOn(env.STS_TOKEN_SIGNER_DO, 'getByName').mockImplementation(name => {
    if (!shardNames.has(name)) throw new Error(`signer addressed as ${name}`);
    lookups.push(name);
    return {
      id: env.STS_TOKEN_SIGNER_DO.idFromName(name),
      mint: async (request: TokenSignRequest): Promise<TokenSignResult> => {
        requests.push(request);
        return {
          status: 'signed',
          tokens: request.request.tokens.map(({ audience, scope }) => ({
            status: 'issued',
            audience,
            scope,
            token: `issued.${scope}`,
            jti: `jti.${scope}`,
            expiresAt: 1_800_000_000,
          })),
        };
      },
    } as unknown as DurableObjectStub<TokenSignerDO>;
  });
  return { requests, lookups };
}

describe('AI Attribution admin grants of the shipped web policy', () => {
  const ADMIN_GRANTS = [STS_AI_ATTRIBUTION_ADMIN_READ, STS_AI_ATTRIBUTION_ADMIN_WRITE];
  const web: MintCaller = {
    channel: 'http',
    workload: 'web',
    identity: 'vercel',
    attestationExp: null,
    claims: { provider: 'vercel' },
  };

  it.each(ADMIN_GRANTS)('issues web $scope in production', async entry => {
    const { requests, lookups } = productionSigner();
    expect(
      await serveMint(
        env,
        { ...config, environment: 'production' },
        { caller: web, request: { tokens: [entry] }, waitUntil, authority: defaultMintAuthority }
      )
    ).toEqual({
      status: 'ok',
      tokens: [
        {
          status: 'issued',
          audience: entry.audience,
          scope: entry.scope,
          token: `issued.${entry.scope}`,
          jti: `jti.${entry.scope}`,
          expiresAt: 1_800_000_000,
        },
      ],
    });
    // One lookup of one production shard, never a staging or unknown object.
    expect(lookups).toHaveLength(1);
    expect(SHARDS.map(shard => `production:${shard}`)).toContain(lookups[0]);
    expect(requests).toEqual([
      {
        environment: 'production',
        workload: 'web',
        identity: 'vercel',
        attestationExp: null,
        request: { tokens: [entry] },
      },
    ]);
    vi.restoreAllMocks();
  });

  it.each(ADMIN_GRANTS)(
    'denies web $scope on the custom staging environment over HTTP',
    async entry => {
      // The custom staging target has no ai-attribution grant, and this fixture's token carries it.
      const response = await postShipped(
        await kilocodeToken('kilocode-app', WEB_PROJECT_ID, WEB_STAGING_ID),
        { tokens: [entry] }
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'audience_not_allowed' }],
      });
    }
  );
});

describe('UTS feed and PAT and org bot key lookup grants of the shipped Web and AI Gateway policies', () => {
  const FEED = { audience: 'uts-feed', scope: 'uts-feed:revocation.read' };
  const GATEWAY_PROJECT_ID = 'prj_cFtsRYRBCm4qa8D35LC2j183FohC';
  const GATEWAY_STAGING_ID = 'env_t9p3Xr8paMqpucgHbz0gg1Xrd4PV';

  it('grants the custom-staging Gateway the feed and both lookups over HTTP', async () => {
    const token = await kilocodeToken(
      'kilocode-ai-gateway',
      GATEWAY_PROJECT_ID,
      GATEWAY_STAGING_ID
    );
    // One token per audience in a call, so the two `uts` lookups go in separate calls.
    for (const lookup of [STS_UTS_PAT_LOOKUP, STS_UTS_BOT_KEY_LOOKUP]) {
      const response = await postShipped(token, { tokens: [FEED, lookup] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'ok',
        tokens: [FEED, lookup].map(entry => ({ status: 'issued', ...entry })),
      });
    }
  });

  it('denies it every other audience and scope', async () => {
    const token = await kilocodeToken(
      'kilocode-ai-gateway',
      GATEWAY_PROJECT_ID,
      GATEWAY_STAGING_ID
    );
    // One token per audience in a call, so the second uts and uts-feed entries go in a second call.
    const calls = [
      [
        { audience: 'uts', scope: 'uts:subjects.revoke', reason: 'scope_not_allowed' },
        {
          audience: 'usage-ingest',
          scope: 'usage-ingest:sts.canary',
          reason: 'scope_not_allowed',
        },
        { audience: 'web', scope: 'web:sts.canary', reason: 'scope_not_allowed' },
        { ...STS_DENIED_PROBE, reason: 'audience_not_allowed' },
        { audience: 'kilo-gateway', scope: 'kilo-gateway:inference', reason: 'unknown_scope' },
      ],
      [
        { audience: 'uts', scope: 'uts:token-exchange', reason: 'scope_not_allowed' },
        { audience: 'uts-feed', scope: 'uts-feed:revocation.write', reason: 'unknown_scope' },
      ],
    ];
    for (const denied of calls) {
      const response = await postShipped(token, {
        tokens: denied.map(({ audience, scope }) => ({ audience, scope })),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'ok',
        tokens: denied.map(entry => ({ status: 'denied', ...entry })),
      });
    }
    expect(await issuedRows()).toEqual([]);
  });

  it.each([FEED, STS_UTS_PAT_LOOKUP, STS_UTS_BOT_KEY_LOOKUP])(
    'allows production Gateway $scope',
    async entry => {
      // The fixture only runs a staging signer. An unavailable result here means policy passed.
      expect(await mintAsShipped('production', 'ai-gateway', entry)).toEqual({
        status: 'unavailable',
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      expect(await issuedRows()).toEqual([]);
      expect(await flushedDenials()).toEqual([]);
    }
  );

  it('denies PAT and org bot key lookups to production and custom-staging Web', async () => {
    for (const entry of [STS_UTS_PAT_LOOKUP, STS_UTS_BOT_KEY_LOOKUP]) {
      expect(await mintAsShipped('production', 'web', entry)).toMatchObject({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'scope_not_allowed' }],
      });
    }
    for (const entry of [STS_UTS_PAT_LOOKUP, STS_UTS_BOT_KEY_LOOKUP]) {
      const response = await postShipped(
        await kilocodeToken('kilocode-app', WEB_PROJECT_ID, WEB_STAGING_ID),
        { tokens: [entry] }
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry }],
      });
    }
    expect(await issuedRows()).toEqual([]);
  });

  it.each([
    ['a kilocode-app preview function', WEB_PROJECT_ID, undefined],
    ['a function from another project id', 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hS', WEB_STAGING_ID],
  ] as const)('refuses the feed to %s over HTTP', async (_name, projectId, customEnvironmentId) => {
    const token = await kilocodeToken('kilocode-app', projectId, customEnvironmentId);
    const response = await postShipped(token, { tokens: [FEED] });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
    expect(await issuedRows()).toEqual([]);
  });

  it('refuses a kilocode-ai-gateway token from another project id', async () => {
    const otherProjectId = 'prj_cFtsRYRBCm4qa8D35LC2j183FohD';
    const token = await kilocodeToken('kilocode-ai-gateway', otherProjectId, GATEWAY_STAGING_ID);
    const response = await postShipped(token, { tokens: [FEED] });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
    expect(await issuedRows()).toEqual([]);
    const denials = await flushedDenials();
    expect(denials).toHaveLength(1);
    expect(denials[0].data.attributes).toMatchObject({
      channel: 'http',
      reason: 'unknown_workload',
      workload: `vercel:team_ItxRShuUkJaEd9GmXMEEgunb/${otherProjectId}`,
    });
  });
});

describe('Bouncer grants of the shipped web and ai-gateway policies', () => {
  const WEB_SCOPES = [STS_BOUNCER_DECIDE, STS_BOUNCER_USAGE_WRITE, STS_BOUNCER_SIGNUP_DECIDE];
  const GATEWAY_SCOPES = [STS_BOUNCER_DECIDE, STS_BOUNCER_USAGE_WRITE];

  function caller(workload: 'web' | 'ai-gateway'): MintCaller {
    return {
      channel: 'http',
      workload,
      identity: 'vercel',
      attestationExp: null,
      claims: { provider: 'vercel' },
    };
  }

  async function mintIn(
    environment: (typeof STS_ENVIRONMENTS)[number],
    workload: 'web' | 'ai-gateway',
    entry: { audience: string; scope: string }
  ) {
    return await serveMint(
      env,
      { ...config, environment },
      {
        caller: caller(workload),
        request: { tokens: [entry] },
        waitUntil,
        authority: defaultMintAuthority,
      }
    );
  }

  it.each([
    ...WEB_SCOPES.map(entry => ['web', entry] as const),
    ...GATEWAY_SCOPES.map(entry => ['ai-gateway', entry] as const),
  ])('lets %s mint a %o token in production', async (workload, entry) => {
    // The policy admits the token, so the mint reaches the token signer. The test Worker's signers
    // belong to staging and refuse a production request, so the answer is `unavailable`, never
    // a denial; the denials below show the same call refused by policy.
    expect(await mintIn('production', workload, entry)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it('refuses the production signup scope to ai-gateway', async () => {
    expect(await mintIn('production', 'ai-gateway', STS_BOUNCER_SIGNUP_DECIDE)).toEqual({
      status: 'ok',
      tokens: [{ status: 'denied', ...STS_BOUNCER_SIGNUP_DECIDE, reason: 'scope_not_allowed' }],
    });
  });

  it.each(WEB_SCOPES)(
    'refuses web and ai-gateway %o outside production, where no Bouncer accepts it',
    async entry => {
      for (const environment of ['staging'] as const) {
        for (const workload of ['web', 'ai-gateway'] as const) {
          expect(await mintIn(environment, workload, entry)).toEqual({
            status: 'ok',
            tokens: [{ status: 'denied', ...entry, reason: 'audience_not_allowed' }],
          });
        }
      }
      expect(await issuedRows()).toEqual([]);
    }
  );
});

describe('scoped session rename notify issuance under the effective policies', () => {
  it('issues the scope only to production Web', async () => {
    const entry = STS_SESSION_INGEST_SESSION_RENAME_NOTIFY;
    const { requests } = productionSigner();
    expect(await mintAsShipped('production', 'web', entry)).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'issued', ...entry }],
    });
    expect(await mintAsShipped('staging', 'web', entry)).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', ...entry }],
    });
    for (const workload of ['ai-gateway', 'o11y', 'session-ingest']) {
      expect(await mintAsShipped('production', workload, entry)).toMatchObject({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry }],
      });
    }
    expect(requests.map(({ workload }) => workload)).toEqual(['web']);
  });
});

describe('phase 2 C1 staging refusals under the shipped policies', () => {
  it.each(
    // The AI gateway's web-audience scopes are granted in staging too, so only production is
    // outside; every other sender holds its scope in production alone.
    SENDERS.filter(([entry, workload]) => !(workload === 'ai-gateway' && entry.audience === 'web'))
  )('refuses %o to its sender %s in staging', async (entry, workload) => {
    const environment = 'staging' as const;
    expect(await mintAsShipped(environment, workload, entry)).toEqual({
      status: 'ok',
      tokens: [
        {
          status: 'denied',
          ...entry,
          reason: refusalReason(environment, workload, entry.audience),
        },
      ],
    });
    expect(await issuedRows()).toEqual([]);
  });
});
