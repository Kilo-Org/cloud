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
  STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  STS_SCOPE_REGISTRY,
  type MintRequest,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOKEN_SIGNER_RETRY_AFTER_SECONDS } from '../../src/constants';
import type { TokenSignerDO, TokenSignRequest, TokenSignResult } from '../../src/dos/TokenSignerDO';
import { handleRequest } from '../../src/http';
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
  drainPending,
  flushedDenials,
  issuedRows,
  mintAsShipped,
  refusalReason,
  signUnder,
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
const WEB_CUSTOM_ID = 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b';
const TEST_DO_CAPABILITY_KEY = 'test-mint-policy-capability-key-0123456789';

async function kilocodeToken(
  project: string,
  projectId: string,
  environment = 'production',
  customEnvironmentId?: string
): Promise<string> {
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

/**
 * `POST /v1/token` with a provider token, under the shipped policies and registry, on the STS of
 * `environment` (production by default: every shipped Vercel policy serves production only).
 */
async function postShipped(
  token: string,
  request: MintRequest,
  environment: StsEnvironment = 'production'
): Promise<Response> {
  vi.stubGlobal('fetch', providerFetch([kilocode]).fetch);
  const ctx = { waitUntil, passThroughOnException: () => undefined, props: {} };
  return await handleRequest(
    new Request(`${config.issuer}/v1/token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
    }),
    { ...env, STS_ENVIRONMENT: environment, STS_DO_CAPABILITY_KEY: TEST_DO_CAPABILITY_KEY },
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
      const development = await serveMint(env, config, {
        caller: web,
        request,
        waitUntil,
        authority: defaultMintAuthority,
      });
      const retired = entry.scope.startsWith('uts:accounts.guided.');
      const production = await mintAsShipped('production', 'web', entry);
      // Development serves no shipped Web policy.
      expect(development).toMatchObject({ status: 'ok', tokens: [{ status: 'denied', ...entry }] });
      if (retired) {
        expect(production).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason: 'unknown_scope' }],
        });
      } else {
        expect(production).toEqual({
          status: 'unavailable',
          retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
        });
      }
    }
  );

  it('issues a production web function the UTS feed over HTTP', async () => {
    const { requests } = productionSigner();
    const response = await postShipped(await kilocodeToken('kilocode-app', WEB_PROJECT_ID), {
      tokens: [UTS_GRANTS[0]],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'issued', ...UTS_GRANTS[0] }],
    });
    expect(requests).toEqual([
      expect.objectContaining({ environment: 'production', workload: 'web' }),
    ]);
    vi.restoreAllMocks();
  });

  it('refuses a preview web function on the mint and bundle routes', async () => {
    const preview = await kilocodeToken('kilocode-app', WEB_PROJECT_ID, 'preview');
    const mint = await postShipped(preview, { tokens: [UTS_GRANTS[0]] });
    expect(mint.status).toBe(401);
    expect(await mint.json()).toEqual({ status: 'identity_rejected' });
    expect(await issuedRows()).toEqual([]);
    const ctx = { waitUntil, passThroughOnException: () => undefined, props: {} };
    const denied = await handleRequest(
      new Request(`${config.issuer}${STS_BUNDLE_HTTP_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${preview}` },
        body: '{}',
      }),
      { ...env, STS_ENVIRONMENT: 'production', STS_DO_CAPABILITY_KEY: TEST_DO_CAPABILITY_KEY },
      ctx as unknown as ExecutionContext,
      defaultMintAuthority
    );
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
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
    // belong to development and refuse a production request, so the answer is `unavailable`, never a
    // denial.
    expect(await mint('production', web, entry)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it.each(ACCOUNT_GRANTS)('serves web no $scope in development', async entry => {
    expect(await mint('development', web, entry)).toEqual({
      status: 'ok',
      tokens: [{ status: 'denied', ...entry, reason: 'unknown_workload' }],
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
      // Only the production target binds the web identity; a preview function is refused.
      const response = await postShipped(
        await kilocodeToken('kilocode-app', WEB_PROJECT_ID, 'preview'),
        { tokens: [entry] }
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ status: 'identity_rejected' });
      expect(await issuedRows()).toEqual([]);
    }
  );

  it('refuses one request naming the same audience twice, so no token carries two scopes', async () => {
    const response = await postShipped(await kilocodeToken('kilocode-app', WEB_PROJECT_ID), {
      tokens: ACCOUNT_GRANTS,
    });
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
    // belong to development and refuse a production request, so the answer is `unavailable`, never a
    // denial.
    expect(await mintAsShipped('production', 'web', { audience: 'uts', scope })).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it.each(WORK_GRANT_SCOPES)('bounds $scope by workload, audience and environment', async scope => {
    const entry = { audience: 'uts', scope };
    // The request schema refuses a scope under an audience it does not belong to, before policy.
    expect(await mintAsShipped('production', 'web', { audience: 'uts-feed', scope })).toEqual({
      status: 'invalid_request',
    });
    // Development serves no shipped Web policy; both bot grants are production only.
    expect(await mintAsShipped('development', 'web', entry)).toEqual({
      status: 'ok',
      tokens: [{ status: 'denied', ...entry, reason: 'unknown_workload' }],
    });
    // Another workload with the uts audience is refused the scope, and a workload without that
    // audience is refused the audience.
    for (const [workload, reason] of [
      ['ai-gateway', 'scope_not_allowed'],
      ['container-usage-meter', 'audience_not_allowed'],
    ] as const) {
      expect(await mintAsShipped('production', workload, entry, { drainPending: false })).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason }],
      });
    }
    await drainPending();
    expect(await issuedRows()).toEqual([]);
  });
});

describe('UTS sandbox scopes of a policy that grants them', () => {
  const SANDBOX_SCOPES = [STS_UTS_SANDBOX_GRANT_ISSUE, STS_UTS_SANDBOX_TOKEN_MINT];
  const SANDBOX_POLICY = `
workload: cloud-agent-next
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: ['uts:sandbox-grant.issue', 'uts:sandbox-token.mint']
`;
  const OTHER_POLICY = `
workload: web
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: ['uts:accounts.read']
`;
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

  beforeEach(() => {
    signUnder(authority);
  });

  it.each(SANDBOX_SCOPES)('mints $scope for the workload its policy grants', async entry => {
    const result = await serveMint(
      env,
      { ...config, environment: 'development' },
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
        { ...config, environment: 'development' },
        { caller: other, request: { tokens: [entry] }, waitUntil, authority }
      );
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
      expect(result.tokens[0]).toMatchObject({ status: 'denied', reason: 'scope_not_allowed' });
    }
  });
});

/**
 * The test Worker's signer objects belong to development and refuse a production request.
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

it.each(['factory', 'cloud-agent-next'])(
  'refuses Factory workflow scopes to hosted %s',
  async workload => {
    const { requests } = productionSigner();
    for (const grant of [STS_UTS_WORKFLOW_TOKEN_MINT, STS_UTS_WORKFLOW_GRANT_VERIFY]) {
      expect(await mintAsShipped('production', workload, grant, { drainPending: false })).toEqual({
        status: 'ok',
        tokens: [
          {
            ...grant,
            status: 'denied',
            reason: refusalReason('production', workload, grant.audience),
          },
        ],
      });
    }
    await drainPending();
    expect(requests).toEqual([]);
    vi.restoreAllMocks();
  }
);

describe('GitHub egress grant of the shipped factory policy', () => {
  const FACTORY_REST = { audience: 'github-egress-rest', scope: 'github-egress-rest:factory' };
  const factory: MintCaller = {
    channel: 'worker-binding',
    workload: 'factory',
    identity: 'worker-binding',
    attestationExp: null,
    claims: {},
  };

  it('issues factory its own REST scope in production', async () => {
    const { requests } = productionSigner();
    expect(
      await serveMint(
        env,
        { ...config, environment: 'production' },
        {
          caller: factory,
          request: { tokens: [FACTORY_REST] },
          waitUntil,
          authority: defaultMintAuthority,
        }
      )
    ).toMatchObject({ status: 'ok', tokens: [{ status: 'issued', ...FACTORY_REST }] });
    expect(requests).toEqual([
      expect.objectContaining({ environment: 'production', workload: 'factory' }),
    ]);
    vi.restoreAllMocks();
  });

  it.each([
    ['web', FACTORY_REST, 'scope_not_allowed'],
    ['git-token-service', FACTORY_REST, 'scope_not_allowed'],
    ['container-usage-meter', FACTORY_REST, 'audience_not_allowed'],
    [
      'factory',
      { audience: 'github-egress-rest', scope: 'github-egress-rest:web' },
      'scope_not_allowed',
    ],
    [
      'factory',
      { audience: 'github-egress-git', scope: 'github-egress-git:web' },
      'audience_not_allowed',
    ],
  ])('refuses %s %o', async (workload, entry, reason) => {
    expect(await mintAsShipped('production', workload, entry)).toEqual({
      status: 'ok',
      tokens: [{ status: 'denied', ...entry, reason }],
    });
    expect(await issuedRows()).toEqual([]);
  });
});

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
    // One lookup of one production shard, never a development or unknown object.
    expect(lookups).toHaveLength(1);
    expect(SHARDS.map(shard => `production:${shard}`)).toContain(lookups[0]);
    expect(requests).toEqual([
      {
        environment: 'production',
        workload: 'web',
        identity: 'vercel',
        attestationExp: null,
        policyIdentityDigest: expect.any(String),
        request: { tokens: [entry] },
      },
    ]);
    vi.restoreAllMocks();
  });

  it.each(ADMIN_GRANTS)(
    'denies web $scope to a custom environment function over HTTP',
    async entry => {
      const response = await postShipped(
        await kilocodeToken('kilocode-app', WEB_PROJECT_ID, 'qa', WEB_CUSTOM_ID),
        { tokens: [entry] }
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ status: 'identity_rejected' });
    }
  );
});

describe('UTS feed and PAT and org bot key lookup grants of the shipped Web and AI Gateway policies', () => {
  const FEED = { audience: 'uts-feed', scope: 'uts-feed:revocation.read' };
  const GATEWAY_PROJECT_ID = 'prj_cFtsRYRBCm4qa8D35LC2j183FohC';

  it('grants the production Gateway the feed and both lookups over HTTP', async () => {
    productionSigner();
    const token = await kilocodeToken('kilocode-ai-gateway', GATEWAY_PROJECT_ID);
    // One token per audience in a call, so the two `uts` lookups go in separate calls.
    for (const lookup of [STS_UTS_PAT_LOOKUP, STS_UTS_BOT_KEY_LOOKUP]) {
      const response = await postShipped(token, { tokens: [FEED, lookup] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'ok',
        tokens: [FEED, lookup].map(entry => ({ status: 'issued', ...entry })),
      });
    }
    vi.restoreAllMocks();
  });

  it('denies it every other audience and scope', async () => {
    const token = await kilocodeToken('kilocode-ai-gateway', GATEWAY_PROJECT_ID);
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
      // The fixture only runs a development signer. An unavailable result here means policy passed.
      expect(await mintAsShipped('production', 'ai-gateway', entry)).toEqual({
        status: 'unavailable',
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      expect(await issuedRows()).toEqual([]);
      expect(await flushedDenials()).toEqual([]);
    }
  );

  it('allows PAT lookup to production Web, and denies org bot key lookup to it', async () => {
    // The fixture only runs a development signer. An unavailable result here means policy passed.
    expect(await mintAsShipped('production', 'web', STS_UTS_PAT_LOOKUP)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);

    expect(
      await mintAsShipped('production', 'web', STS_UTS_BOT_KEY_LOOKUP, { drainPending: false })
    ).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', ...STS_UTS_BOT_KEY_LOOKUP, reason: 'scope_not_allowed' }],
    });
    await drainPending();
    const response = await postShipped(await kilocodeToken('kilocode-app', WEB_PROJECT_ID), {
      tokens: [STS_UTS_BOT_KEY_LOOKUP],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', ...STS_UTS_BOT_KEY_LOOKUP }],
    });
    expect(await issuedRows()).toEqual([]);
  });

  it.each([
    ['a kilocode-app preview function', WEB_PROJECT_ID, 'preview', undefined],
    ['a kilocode-app custom environment function', WEB_PROJECT_ID, 'qa', WEB_CUSTOM_ID],
    [
      'a function from another project id',
      'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hS',
      'production',
      undefined,
    ],
  ] as const)(
    'refuses the feed to %s over HTTP',
    async (_name, projectId, environment, customEnvironmentId) => {
      const token = await kilocodeToken(
        'kilocode-app',
        projectId,
        environment,
        customEnvironmentId
      );
      const response = await postShipped(token, { tokens: [FEED] });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ status: 'identity_rejected' });
      expect(await issuedRows()).toEqual([]);
    }
  );

  it('refuses a kilocode-ai-gateway token from another project id', async () => {
    const otherProjectId = 'prj_cFtsRYRBCm4qa8D35LC2j183FohD';
    const token = await kilocodeToken('kilocode-ai-gateway', otherProjectId);
    const response = await postShipped(token, { tokens: [FEED] }, 'development');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
    expect(await issuedRows()).toEqual([]);
    const denials = await flushedDenials();
    expect(denials).toHaveLength(1);
    expect(denials[0].data.attributes).toMatchObject({
      channel: 'http',
      reason: 'unknown_workload',
      workload: `vercel:team_ItxRShuUkJaEd9GmXMEEgunb/${otherProjectId}`,
      overflow: true,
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
    // belong to development and refuse a production request, so the answer is `unavailable`, never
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
      for (const workload of ['web', 'ai-gateway'] as const) {
        expect(await mintIn('development', workload, entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason: 'unknown_workload' }],
        });
      }
      expect(await issuedRows()).toEqual([]);
    }
  );
});

describe('Session Ingest notification issuance under the effective policies', () => {
  it.each([STS_SESSION_INGEST_SESSION_RENAME_NOTIFY, STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY])(
    'issues $scope only to production Web',
    async entry => {
      const { requests } = productionSigner();
      expect(await mintAsShipped('production', 'web', entry)).toMatchObject({
        status: 'ok',
        tokens: [{ status: 'issued', ...entry }],
      });
      expect(await mintAsShipped('development', 'web', entry)).toMatchObject({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry }],
      });
      for (const workload of ['ai-gateway', 'o11y', 'session-ingest']) {
        expect(
          await mintAsShipped('production', workload, entry, { drainPending: false })
        ).toMatchObject({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry }],
        });
      }
      await drainPending();
      expect(requests.map(({ workload }) => workload)).toEqual(['web']);
    }
  );
});

describe('phase 2 C1 development refusals under the shipped policies', () => {
  it.each(SENDERS)('refuses %o to its sender %s in development', async (entry, workload) => {
    const environment = 'development' as const;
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
