import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_BUNDLE_HTTP_PATH,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  STS_AUTO_ROUTING_DECIDE,
  STS_BOUNCER_DECIDE,
  STS_BOUNCER_SIGNUP_DECIDE,
  STS_BOUNCER_USAGE_WRITE,
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
  STS_CODE_REVIEW_CANCEL,
  STS_CODE_REVIEW_DISPATCH,
  STS_CODE_REVIEW_RETRY_FRESH,
  STS_CODE_REVIEW_STATUS_READ,
  STS_DENIED_PROBE,
  STS_DENIED_PROBE_REASON,
  STS_DENIED_PROBE_WORKLOAD,
  STS_COMMUNITY_CONTRIBUTIONS_DASHBOARD_OPENCODE_SYNC,
  STS_ENVIRONMENTS,
  STS_GITHUB_RELAY_MIGRATION_PROXY_READ,
  STS_KILO_CHAT_MESSAGES_POST_AS_USER,
  STS_MODEL_EVAL_INGEST_INTERNAL_CALL,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
  STS_SECURE_PROXY_FORWARD,
  STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK,
  STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
  STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_SECURITY_SYNC_MANUAL_SYNC,
  STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_USAGE_PUBLISH,
  STS_USAGE_RECORD,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_SCOPE_REGISTRY,
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  STS_O11Y_API_METRICS_WRITE,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
  STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE,
  STS_WEB_BENCHMARK_BOT_TOKEN_MINT,
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  STS_WEB_BOT_SESSION_CALLBACK,
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
  STS_WEB_CLAUDE_BILLING_PAYER_STATE_READ,
  STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
  STS_WEB_CODE_REVIEW_STATUS_CALLBACK,
  STS_WEB_COMPUTE_BALANCE_ALERT,
  STS_WEB_GLANCEABLE_SNAPSHOT_READ,
  STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
  STS_WEB_SCIM_SYNC,
  STS_WEB_SECURITY_ANALYSIS_CALLBACK,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
  STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
  STS_WEB_USAGE_RECEIPTS_READ,
  STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  STS_WEB_USAGE_RECORD_REGION_HANDOFF,
  STS_WEB_USER_DATA_EXPORT_READY,
  isStsDeniedProbe,
  type BundleResult,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDenialBuffers, recordDenial } from '../../src/audit/denials';
import { SecretsBroker, serveWorkerMint } from '../../src/broker';
import {
  TOKEN_SIGNER_RETRY_AFTER_SECONDS,
  TOKEN_SIGNER_SHARDS,
  TOKEN_SIGNER_SLOW_MS,
} from '../../src/constants';
import { getBundleStub, getDenialStub, getTokenSignerStub } from '../../src/dos/stubs';
import type { TokenSignerDO, TokenSignRequest, TokenSignResult } from '../../src/dos/TokenSignerDO';
import { handleRequest, mintResponse } from '../../src/http';
import { workloadPolicyHash } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import {
  defaultMintAuthority,
  serveMint,
  type MintAuthority,
  type MintCaller,
} from '../../src/tokens/mint';
import { stubOfflineNetwork } from './manager';
import { resetDenialObject, resetTokenSignerObject } from './reset';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env } from './test-env';

const FLY_ISSUER = 'https://oidc.fly.io/acme';
const FLY_CLAIMS = {
  org_id: '1111',
  org_name: 'acme',
  app_id: '2222',
  app_name: 'fly-minter',
  machine_id: 'machine-1',
};

const VERCEL_ISSUER = 'https://oidc.vercel.com/acme';
/** An exchanged preview function token (https://vercel.com/docs/oidc/reference). */
const VERCEL_CLAIMS = {
  sub: 'owner:acme:project:acme-web:environment:preview',
  owner: 'acme',
  owner_id: 'team_Acme1',
  project: 'acme-web',
  project_id: 'prj_Web1',
  environment: 'preview',
  act: { iat: Math.floor(Date.now() / 1000) - 60, aud: 'https://vercel.com/acme' },
};

const audiences = Array.from({ length: 9 }, (_, index) => `aud-${index + 1}`);
const scopes = Object.fromEntries(
  audiences.map(audience => [audience, { scopes: [`${audience}:read`] }])
);

/** Nine registered audiences; `probe` may mint for the first eight, `fly-minter` for `aud-1`. */
const authority: MintAuthority = {
  scopes,
  policies: loadPolicies(
    {
      'probe.yaml': `
workload: probe
environments: [staging]
identity:
  kind: worker-binding
secrets: []
audiences: [${audiences.slice(0, 8).join(', ')}]
scopes: [${audiences
        .slice(0, 8)
        .map(audience => `'${audience}:read'`)
        .join(', ')}]
`,
      'fly-minter.yaml': `
workload: fly-minter
environments: [staging]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-minter
  appId: '2222'
secrets: []
audiences: [aud-1]
scopes: ['aud-1:read']
`,
      'fly-prod.yaml': `
workload: fly-prod
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-prod
  appId: '3333'
secrets: []
audiences: [aud-1]
scopes: ['aud-1:read']
`,
      'vercel-web.yaml': `
workload: vercel-web
environments: [staging]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [preview, { customEnvironmentId: env_Staging1 }]
secrets: []
environmentGrants:
  preview:
    audiences: [aud-2]
    scopes: ['aud-2:read']
  custom:env_Staging1:
    audiences: [aud-1]
    scopes: ['aud-1:read']
`,
    },
    { scopeRegistry: scopes }
  ),
};

function entries(count: number): MintRequest['tokens'] {
  return audiences.slice(0, count).map(audience => ({ audience, scope: `${audience}:read` }));
}

let pending: Promise<unknown>[] = [];
const waitUntil = (promise: Promise<unknown>) => {
  pending.push(promise);
};

function mint(caller: string, request: unknown): Promise<MintResult> {
  return serveWorkerMint(env, config, caller, request, waitUntil, authority);
}

it('issues a workflow-mint token only under an explicit STS workload policy', async () => {
  const entry = { audience: 'uts', scope: 'uts:workflow-token.mint' };
  const workflowAuthority: MintAuthority = {
    scopes: defaultMintAuthority.scopes,
    policies: loadPolicies({
      'workflow-fixture.yaml': `
workload: workflow-fixture
environments: [staging]
identity:
  kind: worker-binding
secrets: []
audiences: [uts]
scopes: ['uts:workflow-token.mint']
`,
    }),
  };
  const request = { tokens: [entry] };
  const minted = await serveWorkerMint(
    env,
    config,
    'workflow-fixture',
    request,
    waitUntil,
    workflowAuthority
  );
  if (minted.status !== 'ok' || minted.tokens[0].status !== 'issued') {
    throw new Error(`expected an issued workflow mint credential: ${minted.status}`);
  }
  expect(decodeJwt(minted.tokens[0].token)).toMatchObject({
    aud: entry.audience,
    scope: entry.scope,
    sub: 'service:workflow-fixture',
  });
  expect(await mintAsShipped('production', 'web', entry)).toMatchObject({
    status: 'ok',
    tokens: [{ ...entry, status: 'denied', reason: 'scope_not_allowed' }],
  });
});

beforeEach(async () => {
  pending = [];
  clearDenialBuffers();
  stubOfflineNetwork();
  for (const shard of SHARDS) await resetTokenSignerObject(getTokenSignerStub(env, config, shard));
  await resetDenialObject(getDenialStub(env, config));
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

const SHARDS = Array.from({ length: TOKEN_SIGNER_SHARDS }, (_, shard) => shard);

/** The issued rows of every signer shard. */
async function issuedRows(): Promise<Array<{ data: { attributes: Record<string, unknown> } }>> {
  const rows: Array<{ type: string; data: { attributes: Record<string, unknown> } }> = [];
  for (const shard of SHARDS) {
    const events = await runInDurableObject(
      getTokenSignerStub(env, config, shard),
      (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(
            row =>
              JSON.parse(row.event) as {
                type: string;
                data: { attributes: Record<string, unknown> };
              }
          )
    );
    rows.push(...events);
  }
  return rows.filter(event => event.type === 'ai.kilo.sts.token.issued');
}

/** Writes the open denial windows as audit events and returns them. */
async function flushedDenials(): Promise<
  Array<{ type: string; data: { attributes: Record<string, unknown> } }>
> {
  await Promise.all(pending);
  const stub = getDenialStub(env, config);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`UPDATE denial_window SET minute = '2020-01-01T00:00'`);
  });
  await runDurableObjectAlarm(stub);
  return await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event))
  );
}

describe('worker-binding mint', () => {
  it('issues a batch of 8 in one signer call with one audit row', async () => {
    const signerCalls = vi.fn();
    const namespace = env.STS_TOKEN_SIGNER_DO;
    const getByName = namespace.getByName.bind(namespace);
    const spy = vi.spyOn(namespace, 'getByName').mockImplementation(name => {
      const real = getByName(name);
      return {
        id: real.id,
        mint: async (...args: Parameters<TokenSignerDO['mint']>) => {
          signerCalls();
          return await real.mint(...args);
        },
      } as unknown as DurableObjectStub<TokenSignerDO>;
    });

    const result = await mint('probe', { tokens: entries(8) });
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.tokens.map(token => token.status)).toEqual(Array(8).fill('issued'));
    expect(result.tokens.map(token => token.audience)).toEqual(audiences.slice(0, 8));
    expect(signerCalls).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    const rows = await issuedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].data.attributes).toMatchObject({
      tokenCount: 8,
      audiences: audiences.slice(0, 8),
      jtis: result.tokens.map(token => (token.status === 'issued' ? token.jti : null)),
    });
    expect(pending).toHaveLength(0);
  });

  it('spreads the calls of one workload over every signer shard', async () => {
    const kids = new Set<string>();
    for (let call = 0; call < 40; call += 1) {
      const result = await mint('probe', { tokens: entries(1) });
      if (result.status !== 'ok' || result.tokens[0].status !== 'issued') {
        throw new Error(`expected an issued token, got ${JSON.stringify(result)}`);
      }
      kids.add(String(decodeProtectedHeader(result.tokens[0].token).kid));
    }
    // Each shard signs with its own key; 40 random picks miss a shard with odds near 4 x 0.75^40.
    expect(kids.size).toBe(TOKEN_SIGNER_SHARDS);
  });

  it('refuses 9 tokens and a duplicate audience as invalid requests, signing nothing', async () => {
    expect(await mint('probe', { tokens: entries(9) })).toEqual({ status: 'invalid_request' });
    expect(
      await mint('probe', { tokens: [...entries(2), { audience: 'aud-1', scope: 'aud-1:read' }] })
    ).toEqual({ status: 'invalid_request' });
    expect(await mint('probe', { tokens: [] })).toEqual({ status: 'invalid_request' });
    expect(await issuedRows()).toEqual([]);
  });

  it('refuses an audience or scope over 256 characters as an invalid request and records no denial', async () => {
    const longAudience = 'a'.repeat(257);
    for (const entry of [
      { audience: 'aud-1', scope: `aud-1:${'r'.repeat(251)}` },
      { audience: longAudience, scope: `${longAudience}:read` },
    ]) {
      expect(await mint('probe', { tokens: [entry] })).toEqual({ status: 'invalid_request' });
    }
    expect(pending).toEqual([]);
    expect(await issuedRows()).toEqual([]);
  });

  it('records the valid denials of a hop that also holds one no denial row can hold', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hop = recordDenial(
      env,
      config,
      {
        kind: 'token',
        channel: 'worker-binding',
        reason: 'unknown_scope',
        actor: 'probe',
        audience: 'aud-1',
        scope: 'aud-1:write',
        claims: {},
      },
      {
        kind: 'token',
        channel: 'worker-binding',
        reason: 'unknown_scope',
        actor: 'x'.repeat(257),
        claims: {},
      }
    );
    if (hop !== null) pending.push(hop);
    const denials = await flushedDenials();
    expect(denials.map(event => event.data.attributes.workload)).toEqual(['probe']);
  });

  it('denies an audience the policy does not grant, audits the denial, and issues the rest', async () => {
    const result = await mint('probe', {
      tokens: [
        { audience: 'aud-1', scope: 'aud-1:read' },
        { audience: 'aud-9', scope: 'aud-9:read' },
      ],
    });
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.tokens[0]).toMatchObject({ status: 'issued', audience: 'aud-1' });
    expect(result.tokens[1]).toEqual({
      status: 'denied',
      audience: 'aud-9',
      scope: 'aud-9:read',
      reason: 'audience_not_allowed',
    });
    const denials = await flushedDenials();
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({
      type: 'ai.kilo.sts.token.denied',
      data: {
        outcome: 'denied',
        attributes: {
          channel: 'worker-binding',
          reason: 'audience_not_allowed',
          workload: 'probe',
          audience: 'aud-9',
          scope: 'aud-9:read',
          count: 1,
        },
      },
    });
  });

  it('denies a scope the registry does not list', async () => {
    const result = await mint('probe', { tokens: [{ audience: 'aud-1', scope: 'aud-1:write' }] });
    expect(result).toEqual({
      status: 'ok',
      tokens: [
        { status: 'denied', audience: 'aud-1', scope: 'aud-1:write', reason: 'unknown_scope' },
      ],
    });
    expect(await issuedRows()).toEqual([]);
    const denials = await flushedDenials();
    expect(denials.map(event => event.data.attributes.reason)).toEqual(['unknown_scope']);
  });

  it('denies every token of a caller with no policy, without a signer call', async () => {
    const result = await mint('nobody', { tokens: entries(2) });
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.tokens.map(token => token.status === 'denied' && token.reason)).toEqual([
      'unknown_workload',
      'unknown_workload',
    ]);
    expect(await issuedRows()).toEqual([]);
    // Both denials of the call go to the denial object in one hop.
    expect(pending).toHaveLength(1);
  });

  it('refuses a caller whose policy binds another identity kind', async () => {
    expect(await mint('fly-minter', { tokens: entries(1) })).toEqual({
      status: 'identity_rejected',
    });
    const denials = await flushedDenials();
    expect(denials[0].data.attributes).toMatchObject({
      reason: 'identity_rejected',
      workload: 'fly-minter',
    });
    expect(denials[0].data.attributes.audience).toBeUndefined();
  });

  it.each(['unavailable', 'failed', 'incomplete'] as const)(
    'answers unavailable and returns no token for a %s signer outcome',
    async outcome => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const namespace = env.STS_TOKEN_SIGNER_DO;
      const addressed: string[] = [];
      vi.spyOn(namespace, 'getByName').mockImplementation(name => {
        addressed.push(name);
        return {
          id: namespace.idFromName(name),
          mint: async () => {
            if (outcome === 'failed') throw new TypeError('signer RPC rejected');
            return outcome === 'unavailable'
              ? { status: 'unavailable' }
              : { status: 'signed', tokens: [] };
          },
        } as unknown as DurableObjectStub<TokenSignerDO>;
      });
      const result = await mint('probe', { tokens: entries(2) });
      expect(result).toEqual({
        status: 'unavailable',
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      const response = mintResponse(result);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(String(TOKEN_SIGNER_RETRY_AFTER_SECONDS));
      if (outcome === 'incomplete') {
        expect(log).toHaveBeenCalledExactlyOnceWith(
          'sts: token signer answered without a requested token',
          {
            stage: 'signer',
            workload: 'probe',
            outcome,
            elapsedMs: expect.any(Number),
            retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
          }
        );
        return;
      }
      expect(log).toHaveBeenCalledExactlyOnceWith(
        'sts: token signer call failed; no token is returned',
        {
          event: 'sts.token_signer.call_failed',
          stage: 'signer',
          workload: 'probe',
          shard: expect.any(Number),
          outcome,
          elapsedMs: expect.any(Number),
          retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
        }
      );
      // The record names one of the shards, and it is the one the call addressed.
      const [, record] = log.mock.calls[0] as [string, { shard: number }];
      expect(addressed).toEqual([`${config.environment}:${record.shard}`]);
    }
  );

  it('logs a slow signer call and no slow record for a fast successful call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const namespace = env.STS_TOKEN_SIGNER_DO;
    const addressed: string[] = [];
    let delayMs = TOKEN_SIGNER_SLOW_MS + 200;
    vi.spyOn(namespace, 'getByName').mockImplementation(name => {
      addressed.push(name);
      return {
        id: namespace.idFromName(name),
        mint: async (request: TokenSignRequest): Promise<TokenSignResult> => {
          await new Promise(resolve => setTimeout(resolve, delayMs));
          return {
            status: 'signed',
            tokens: request.request.tokens.map(({ audience, scope }) => ({
              status: 'issued',
              audience,
              scope,
              token: 'issued-token',
              jti: 'jti',
              expiresAt: 1_800_000_000,
            })),
          };
        },
      } as unknown as DurableObjectStub<TokenSignerDO>;
    });
    const result = await mint('probe', { tokens: entries(1) });
    expect(result).toMatchObject({ status: 'ok', tokens: [{ status: 'issued' }] });
    expect(warn).toHaveBeenCalledExactlyOnceWith('sts: token signer call was slow', {
      event: 'sts.token_signer.call_slow',
      stage: 'signer',
      workload: 'probe',
      shard: expect.any(Number),
      elapsedMs: expect.any(Number),
      outcome: 'signed',
    });
    const [, record] = warn.mock.calls[0] as [string, { shard: number; elapsedMs: number }];
    expect(record.elapsedMs).toBeGreaterThanOrEqual(TOKEN_SIGNER_SLOW_MS);
    expect(addressed).toEqual([`${config.environment}:${record.shard}`]);
    // The record names no token and no claim.
    expect(Object.keys(record).sort()).toEqual([
      'elapsedMs',
      'event',
      'outcome',
      'shard',
      'stage',
      'workload',
    ]);

    warn.mockClear();
    delayMs = 0;
    const fast = await mint('probe', { tokens: entries(1) });
    expect(fast).toMatchObject({ status: 'ok', tokens: [{ status: 'issued' }] });
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses a binding without valid props', async () => {
    const ctx = { props: {}, waitUntil: () => undefined, passThroughOnException: () => undefined };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broker = new SecretsBroker(ctx as unknown as ExecutionContext, env);
    expect(await broker.mintTokens({ tokens: entries(1) })).toEqual({
      status: 'identity_rejected',
    });
  });
});

describe('HTTP mint', () => {
  // One provider key for the file: STS's isolate keeps the verifier, and its key set, per policy index.
  let provider: TestProvider;
  let vercel: TestProvider;

  beforeAll(async () => {
    provider = await createProvider(FLY_ISSUER, config.issuer);
    vercel = await createProvider(VERCEL_ISSUER, config.issuer);
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', providerFetch([provider, vercel]).fetch);
  });

  async function post(body: string, token?: string): Promise<Response> {
    const ctx = { waitUntil, passThroughOnException: () => undefined, props: {} };
    return await handleRequest(
      new Request(`${config.issuer}/v1/token`, {
        method: 'POST',
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
        body,
      }),
      env,
      ctx as unknown as ExecutionContext,
      authority
    );
  }

  it('uses only the scopes granted to the verified Vercel target', async () => {
    const request = JSON.stringify({ tokens: entries(2) });
    const preview = await post(request, await signToken(vercel, VERCEL_CLAIMS));
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      status: 'ok',
      tokens: [
        { status: 'denied', audience: 'aud-1', reason: 'audience_not_allowed' },
        { status: 'issued', audience: 'aud-2' },
      ],
    });
    const custom = await post(
      request,
      await signToken(vercel, {
        ...VERCEL_CLAIMS,
        sub: 'owner:acme:project:acme-web:environment:staging',
        environment: 'staging',
        custom_environment_id: 'env_Staging1',
      })
    );
    expect(custom.status).toBe(200);
    expect(await custom.json()).toMatchObject({
      status: 'ok',
      tokens: [
        { status: 'issued', audience: 'aud-1' },
        { status: 'denied', audience: 'aud-2', reason: 'audience_not_allowed' },
      ],
    });
  });

  it('caps the token at the attestation exp', async () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const token = await signToken(provider, FLY_CLAIMS, { issuedAt, expiresAt: issuedAt + 120 });
    const response = await post(JSON.stringify({ tokens: entries(1) }), token);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.json<MintResult>();
    if (result.status !== 'ok' || result.tokens[0].status !== 'issued') {
      throw new Error(`expected an issued token, got ${JSON.stringify(result)}`);
    }
    expect(result.tokens[0].expiresAt).toBe(issuedAt + 120);
    expect(decodeJwt(result.tokens[0].token)).toMatchObject({
      sub: 'service:fly-minter',
      aud: 'aud-1',
      exp: issuedAt + 120,
    });
    expect((await issuedRows())[0].data.attributes).toMatchObject({
      identity: 'fly',
      attestationCapped: true,
    });
  });

  it('issues a Vercel function the audience and scope its policy grants', async () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const token = await signToken(vercel, VERCEL_CLAIMS, { issuedAt, expiresAt: issuedAt + 3600 });
    const response = await post(
      JSON.stringify({ tokens: [{ audience: 'aud-2', scope: 'aud-2:read' }] }),
      token
    );
    expect(response.status).toBe(200);
    const result = await response.json<MintResult>();
    if (result.status !== 'ok' || result.tokens[0].status !== 'issued') {
      throw new Error(`expected an issued token, got ${JSON.stringify(result)}`);
    }
    expect(decodeJwt(result.tokens[0].token)).toMatchObject({
      sub: 'service:vercel-web',
      aud: 'aud-2',
    });
    expect((await issuedRows())[0].data.attributes).toMatchObject({ identity: 'vercel' });
  });

  it('denies every token as attestation_expiring when the attestation leaves under 60 seconds', async () => {
    const issuedAt = Math.floor(Date.now() / 1000) - 600;
    const token = await signToken(provider, FLY_CLAIMS, { issuedAt, expiresAt: issuedAt + 630 });
    const response = await post(JSON.stringify({ tokens: entries(1) }), token);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      tokens: [
        {
          status: 'denied',
          audience: 'aud-1',
          scope: 'aud-1:read',
          reason: 'attestation_expiring',
        },
      ],
    });
    expect(await issuedRows()).toEqual([]);
    const denials = await flushedDenials();
    expect(denials[0].data.attributes).toMatchObject({
      channel: 'http',
      reason: 'attestation_expiring',
      claims: ['provider=fly'],
    });
  });

  it('refuses a missing bearer, a bad body and an oversized body with the contract statuses', async () => {
    const missing = await post(JSON.stringify({ tokens: entries(1) }));
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ status: 'identity_rejected' });

    const token = await signToken(provider, FLY_CLAIMS);
    const invalid = await post('not json', token);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ status: 'invalid_request' });

    const oversized = await post('x'.repeat(5 * 1024), token);
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ status: 'invalid_request' });
  });

  it('refuses a verified identity whose policy is for another environment, auditing the real reason', async () => {
    const token = await signToken(provider, {
      ...FLY_CLAIMS,
      app_name: 'fly-prod',
      app_id: '3333',
    });
    const response = await post(JSON.stringify({ tokens: entries(1) }), token);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
    expect(await issuedRows()).toEqual([]);
    const denials = await flushedDenials();
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({ type: 'ai.kilo.sts.token.denied' });
    expect(denials[0].data.attributes).toMatchObject({
      channel: 'http',
      reason: 'environment_mismatch',
      workload: 'fly-prod',
    });
    expect(denials[0].data.attributes.audience).toBeUndefined();
  });
  it('logs a token that did not verify and records no denial', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const other = await createProvider(FLY_ISSUER, config.issuer);
    const forged = await signToken(other, FLY_CLAIMS);
    const response = await post(JSON.stringify({ tokens: entries(1) }), forged);
    expect(response.status).toBe(401);
    expect(pending).toHaveLength(0);
    expect(JSON.stringify(warnings.mock.calls)).not.toContain(forged);
  });
});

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
    await stub.putBundle({
      workload: 'web',
      secrets: {
        UTS_KILO_WEB_CLIENT_KEY: { value: 'fixture-value', version: 1, id: 'fixture-id' },
      },
      missing: [],
      policyHash: await workloadPolicyHash('staging', 'web'),
      fetchedAt: new Date().toISOString(),
      stale: false,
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

describe('UTS feed and PAT lookup grants of the shipped Web and AI Gateway policies', () => {
  const FEED = { audience: 'uts-feed', scope: 'uts-feed:revocation.read' };
  const GATEWAY_PROJECT_ID = 'prj_cFtsRYRBCm4qa8D35LC2j183FohC';
  const GATEWAY_STAGING_ID = 'env_t9p3Xr8paMqpucgHbz0gg1Xrd4PV';

  it('grants the custom-staging Gateway the feed and PAT lookup over HTTP', async () => {
    const response = await postShipped(
      await kilocodeToken('kilocode-ai-gateway', GATEWAY_PROJECT_ID, GATEWAY_STAGING_ID),
      { tokens: [FEED, STS_UTS_PAT_LOOKUP] }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'ok',
      tokens: [FEED, STS_UTS_PAT_LOOKUP].map(entry => ({ status: 'issued', ...entry })),
    });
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

  it.each([FEED, STS_UTS_PAT_LOOKUP])('allows production Gateway $scope', async entry => {
    // The fixture only runs a staging signer. An unavailable result here means policy passed.
    expect(await mintAsShipped('production', 'ai-gateway', entry)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it('denies PAT lookup to production and custom-staging Web', async () => {
    expect(await mintAsShipped('production', 'web', STS_UTS_PAT_LOOKUP)).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', ...STS_UTS_PAT_LOOKUP, reason: 'scope_not_allowed' }],
    });
    const response = await postShipped(
      await kilocodeToken('kilocode-app', WEB_PROJECT_ID, WEB_STAGING_ID),
      { tokens: [STS_UTS_PAT_LOOKUP] }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'ok',
      tokens: [{ status: 'denied', ...STS_UTS_PAT_LOOKUP }],
    });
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

/** Mints `entry` for `workload` under the shipped policies and registry, with no identity check. */
async function mintAsShipped(
  environment: (typeof STS_ENVIRONMENTS)[number],
  workload: string,
  entry: { audience: string; scope: string }
) {
  const result = await serveMint(
    env,
    { ...config, environment },
    {
      caller: { channel: 'http', workload, identity: 'test', attestationExp: null, claims: {} },
      request: { tokens: [entry] },
      waitUntil,
      authority: defaultMintAuthority,
    }
  );
  await Promise.all(pending);
  return result;
}

/** The reason the shipped policies refuse `workload` a scope its policy does not grant. */
function refusalReason(
  environment: (typeof STS_ENVIRONMENTS)[number],
  workload: string,
  audience: string
): 'unknown_workload' | 'audience_not_allowed' | 'scope_not_allowed' {
  const policy = defaultMintAuthority.policies.get(environment, workload);
  if (policy === null) return 'unknown_workload';
  return policy.audiences.includes(audience) ? 'scope_not_allowed' : 'audience_not_allowed';
}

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

describe('phase 4 service scopes and CI scopes under the shipped policies', () => {
  // A mint holds one token per audience, so each scope is asked for in a request of its own.
  const SERVICE_SCOPES = [
    STS_SECURE_PROXY_FORWARD,
    STS_USAGE_PUBLISH,
    STS_USAGE_RECORD,
    STS_O11Y_API_METRICS_WRITE,
    STS_O11Y_ALERTING_READ,
    STS_O11Y_ALERTING_WRITE,
    STS_SECURITY_SYNC_MANUAL_SYNC,
    STS_SECURITY_SYNC_DISMISS_FINDING,
    STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
    STS_WEB_MCP_CATALOG_TOKEN_MINT,
    STS_COMMUNITY_CONTRIBUTIONS_DASHBOARD_OPENCODE_SYNC,
  ];
  const CATALOG_MINT_SENDERS = [
    'ci-cloud-catalog-merge',
    'ci-kilo-app-changelog-history',
    'ci-kilo-app-release-notes',
  ];
  /**
   * The dual-accept grants, each the caller its receiver admits: usage-ingest's queue consumer
   * records usage at the web app; the AI gateway publishes LLM and Enkrypt usage and the web app
   * Exa usage to usage-ingest; both write O11y API metrics and only the web app reads and changes
   * O11y alerting; only the AI gateway forwards to the Secure Proxy. Every environment.
   */
  const GRANTED: Readonly<Record<string, readonly { audience: string; scope: string }[]>> = {
    'usage-ingest': [STS_USAGE_RECORD],
    'ai-gateway': [STS_USAGE_PUBLISH, STS_O11Y_API_METRICS_WRITE, STS_SECURE_PROXY_FORWARD],
    web: [
      STS_USAGE_PUBLISH,
      STS_O11Y_API_METRICS_WRITE,
      STS_O11Y_ALERTING_READ,
      STS_O11Y_ALERTING_WRITE,
    ],
  };
  /**
   * Production-only phase 4 scope grants for the Web and Security Sync callers.
   */
  const PRODUCTION_GRANTED: Readonly<
    Record<string, readonly { audience: string; scope: string }[]>
  > = {
    web: [STS_SECURITY_SYNC_MANUAL_SYNC, STS_SECURITY_SYNC_DISMISS_FINDING],
    'cloudflare-security-sync': [STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH],
  };
  const shipped = STS_ENVIRONMENTS.flatMap(environment =>
    defaultMintAuthority.policies
      .forEnvironment(environment)
      .map(policy => ({ environment, workload: policy.workload, policy }))
  );

  it('covers the web, usage-ingest, ai-gateway and o11y policies in every environment', () => {
    for (const environment of STS_ENVIRONMENTS) {
      const workloads = shipped
        .filter(entry => entry.environment === environment)
        .map(entry => entry.workload);
      expect(workloads).toEqual(
        expect.arrayContaining(['web', 'usage-ingest', 'ai-gateway', 'o11y'])
      );
    }
  });

  it.each(CATALOG_MINT_SENDERS)(
    'admits %s to mint the catalog scope only in production',
    async workload => {
      const entry = STS_WEB_MCP_CATALOG_TOKEN_MINT;
      // Production reaches the signer; the local signer only serves staging.
      expect(await mintAsShipped('production', workload, entry)).toEqual({
        status: 'unavailable',
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      expect(await flushedDenials()).toEqual([]);
      expect(await mintAsShipped('staging', workload, entry)).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'unknown_workload' }],
      });
    }
  );

  it('issues each dual-accept scope to exactly its caller in staging', async () => {
    for (const [workload, granted] of Object.entries(GRANTED)) {
      for (const entry of granted) {
        const result = await mintAsShipped('staging', workload, entry);
        if (result.status !== 'ok' || result.tokens[0]?.status !== 'issued') {
          throw new Error(
            `expected ${workload} to get ${entry.scope}, got ${JSON.stringify(result)}`
          );
        }
        expect(decodeJwt(result.tokens[0].token)).toMatchObject({
          sub: `service:${workload}`,
          env: 'staging',
          aud: entry.audience,
          scope: entry.scope,
        });
      }
    }
  });

  it.each(['staging', 'production'] as const)(
    'hands each dual-accept scope of exactly its caller to the %s token signer',
    async environment => {
      // The test Worker's signer objects run as staging and refuse a request for another
      // environment, so this records what the policy decision hands the signer instead of signing.
      const signed: Array<Parameters<TokenSignerDO['mint']>[0]> = [];
      const namespace = env.STS_TOKEN_SIGNER_DO;
      const spy = vi.spyOn(namespace, 'getByName').mockImplementation(
        name =>
          ({
            id: namespace.idFromName(name),
            mint: async (request: Parameters<TokenSignerDO['mint']>[0]) => {
              signed.push(request);
              return { status: 'unavailable' };
            },
          }) as unknown as DurableObjectStub<TokenSignerDO>
      );
      try {
        for (const [workload, granted] of Object.entries(GRANTED)) {
          for (const entry of granted) {
            signed.length = 0;
            await mintAsShipped(environment, workload, entry);
            expect(signed).toEqual([
              expect.objectContaining({
                environment,
                workload,
                request: { tokens: [{ audience: entry.audience, scope: entry.scope }] },
              }),
            ]);
          }
        }
      } finally {
        spy.mockRestore();
      }
    }
  );

  it.each(shipped)(
    'refuses $workload in $environment every phase 4 service or CI scope it is not granted, never as unknown_scope',
    async ({ environment, workload, policy }) => {
      const granted = [
        ...(GRANTED[workload] ?? []),
        ...(environment === 'production' ? (PRODUCTION_GRANTED[workload] ?? []) : []),
      ];
      if (environment === 'production' && CATALOG_MINT_SENDERS.includes(workload)) {
        granted.push(STS_WEB_MCP_CATALOG_TOKEN_MINT);
      }
      for (const entry of SERVICE_SCOPES.filter(scope => !granted.includes(scope))) {
        // A policy holding the audience for another scope is refused the scope; otherwise the audience.
        const reason = policy.audiences.includes(entry.audience)
          ? 'scope_not_allowed'
          : 'audience_not_allowed';
        expect(await mintAsShipped(environment, workload, entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
    }
  );

  it.each(STS_ENVIRONMENTS)(
    'refuses each dual-accept scope to the other receivers and callers in %s',
    async environment => {
      const refusals = [
        { workload: 'usage-ingest', entry: STS_USAGE_PUBLISH, reason: 'audience_not_allowed' },
        {
          workload: 'usage-ingest',
          entry: STS_O11Y_API_METRICS_WRITE,
          reason: 'audience_not_allowed',
        },
        { workload: 'web', entry: STS_USAGE_RECORD, reason: 'audience_not_allowed' },
        { workload: 'web', entry: STS_SECURE_PROXY_FORWARD, reason: 'audience_not_allowed' },
        { workload: 'ai-gateway', entry: STS_O11Y_ALERTING_READ, reason: 'scope_not_allowed' },
        { workload: 'ai-gateway', entry: STS_O11Y_ALERTING_WRITE, reason: 'scope_not_allowed' },
        {
          workload: 'ai-gateway',
          entry: STS_USAGE_RECORD,
          // The gateway holds audience web in staging, but not the queue scope.
          reason: 'scope_not_allowed',
        },
        { workload: 'o11y', entry: STS_O11Y_API_METRICS_WRITE, reason: 'audience_not_allowed' },
        {
          workload: 'usage-ingest',
          entry: STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
          reason: 'scope_not_allowed',
        },
      ];
      for (const { workload, entry, reason } of refusals) {
        expect(await mintAsShipped(environment, workload, entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
    }
  );

  it.each(STS_ENVIRONMENTS)(
    'limits Security Sync to the Web notification dispatch grant in %s',
    async environment => {
      const refusals = [
        [STS_SECURITY_SYNC_MANUAL_SYNC, 'audience_not_allowed'],
        [STS_SECURITY_SYNC_DISMISS_FINDING, 'audience_not_allowed'],
        [STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE, 'scope_not_allowed'],
      ] as const;
      for (const [entry, productionReason] of refusals) {
        const reason = environment === 'production' ? productionReason : 'unknown_workload';
        expect(await mintAsShipped(environment, 'cloudflare-security-sync', entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
    }
  );
});

describe('phase 2 C1 grants under the shipped policies', () => {
  /**
   * Each phase 2 C1 scope and its sender, the workload its docblock in scopes.ts names.
   * Scopes with multiple senders have one row per sender.
   */
  const SENDERS = [
    [STS_WEB_COMPUTE_BALANCE_ALERT, 'container-usage-meter'],
    [STS_WEB_SCIM_SYNC, 'cloudflare-scim-sync'],
    [STS_WEB_USER_DATA_EXPORT_READY, 'user-data-export'],
    [STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH, 'cloudflare-security-sync'],
    [STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE, 'security-auto-analysis'],
    [STS_WEB_BENCHMARK_BOT_TOKEN_MINT, 'auto-routing-benchmark'],
    [STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE, 'auto-routing-benchmark'],
    [STS_WEB_USAGE_RECEIPTS_READ, 'auto-routing-benchmark'],
    [STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ, 'auto-routing-benchmark'],
    [STS_WEB_USAGE_RECORD_BENCHMARK_GRADER, 'auto-routing-benchmark'],
    [STS_WEB_USAGE_RECORD_CLASSIFIER, 'auto-routing'],
    [STS_WEB_USAGE_RECORD_REGION_HANDOFF, 'ai-gateway'],
    [STS_WEB_CLAUDE_BILLING_PAYER_STATE_READ, 'ai-gateway'],
    [STS_WEB_GLANCEABLE_SNAPSHOT_READ, 'notifications'],
    [STS_WEB_BYOC_CREDENTIALS_READ, 'cloud-agent-next'],
    [STS_WEB_BYOC_CREDENTIALS_WRITE, 'cloud-agent-next'],
    [STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH, 'cloud-agent-next'],
    [STS_WEB_BOT_SESSION_CALLBACK, 'cloud-agent-next'],
    [STS_WEB_SECURITY_ANALYSIS_CALLBACK, 'cloud-agent-next'],
    [STS_WEB_CODE_REVIEW_AGENT_CALLBACK, 'cloud-agent-next'],
    [{ audience: 'web', scope: 'web:cloud-agent-automation.authorize' }, 'cloud-agent-next'],
    [STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK, 'cloud-agent-next'],
    [STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK, 'cloud-agent-next'],
    [STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK, 'cloud-agent-next'],
    [STS_WEB_CODE_REVIEW_STATUS_CALLBACK, 'kilo-code-review-worker'],
    [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'web'],
    [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'kilo-code-review-worker'],
    [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'security-auto-analysis'],
    [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'cloudflare-webhook-agent-ingest'],
    [STS_CLOUD_AGENT_NEXT_SESSION_UPDATE, 'kilo-code-review-worker'],
    [STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP, 'web'],
    [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, 'web'],
    [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, 'kilo-code-review-worker'],
    [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, 'cloudflare-webhook-agent-ingest'],
    [STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ, 'web'],
    [STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ, 'web'],
    [STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ, 'web'],
    [STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ, 'web'],
    [STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START, 'web'],
    [STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP, 'web'],
    [STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE, 'web'],
    [STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ, 'web'],
    [STS_CODE_REVIEW_DISPATCH, 'web'],
    [STS_CODE_REVIEW_STATUS_READ, 'web'],
    [STS_CODE_REVIEW_CANCEL, 'web'],
    [STS_CODE_REVIEW_RETRY_FRESH, 'web'],
    [STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE, 'web'],
    [STS_SECURITY_SYNC_MANUAL_SYNC, 'web'],
    [STS_SECURITY_SYNC_DISMISS_FINDING, 'web'],
    [STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL, 'web'],
    [STS_MODEL_EVAL_INGEST_INTERNAL_CALL, 'web'],
    [STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL, 'web'],
    [STS_SESSION_SYNC_INTERNAL_CALL, 'web'],
    [STS_NOTIFICATIONS_INTERNAL_CALL, 'web'],
    [STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH, 'ai-gateway'],
    [STS_KILO_CHAT_MESSAGES_POST_AS_USER, 'web'],
    [STS_AUTO_ROUTING_ADMIN_READ, 'web'],
    [STS_AUTO_ROUTING_ADMIN_WRITE, 'web'],
    [STS_AUTO_ROUTING_DECIDE, 'ai-gateway'],
    [STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ, 'web'],
    [STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE, 'web'],
    [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ, 'web'],
    [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ, 'ai-gateway'],
    [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ, 'auto-routing'],
    [STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE, 'ai-gateway'],
    [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL, 'auto-routing'],
    [STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ, 'auto-routing'],
  ] as const;
  const production = defaultMintAuthority.policies
    .forEnvironment('production')
    .map(policy => ({ workload: policy.workload }));

  it.each(SENDERS)('lets the sender of %o, %s, mint it in production', async (entry, workload) => {
    // The policy admits the token, so the mint reaches the token signer. The test Worker's signers
    // belong to staging and refuse a production request, so the answer is `unavailable`, never
    // a denial.
    expect(await mintAsShipped('production', workload, entry)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(await issuedRows()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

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

  it.each([STS_WEB_USAGE_RECORD_REGION_HANDOFF, STS_WEB_CLAUDE_BILLING_PAYER_STATE_READ])(
    'lets only ai-gateway mint %o in staging',
    async entry => {
      const issued = await mintAsShipped('staging', 'ai-gateway', entry);
      if (issued.status !== 'ok' || issued.tokens[0]?.status !== 'issued') {
        throw new Error(`expected an issued token, got ${JSON.stringify(issued)}`);
      }
      expect(decodeJwt(issued.tokens[0].token)).toMatchObject({
        sub: 'service:ai-gateway',
        env: 'staging',
        aud: entry.audience,
        scope: entry.scope,
      });
      expect(await flushedDenials()).toEqual([]);
      expect(await mintAsShipped('staging', 'web', entry)).toEqual({
        status: 'ok',
        tokens: [
          {
            status: 'denied',
            ...entry,
            reason: refusalReason('staging', 'web', entry.audience),
          },
        ],
      });
    }
  );

  it.each(production)(
    'refuses $workload in production every phase 2 C1 scope it is not granted, never as unknown_scope',
    async ({ workload }) => {
      const granted = new Set(
        SENDERS.filter(([, sender]) => sender === workload).map(([entry]) => entry.scope)
      );
      const refused = new Set(
        SENDERS.map(([entry]) => entry).filter(entry => !granted.has(entry.scope))
      );
      for (const entry of refused) {
        expect(await mintAsShipped('production', workload, entry)).toEqual({
          status: 'ok',
          tokens: [
            {
              status: 'denied',
              ...entry,
              reason: refusalReason('production', workload, entry.audience),
            },
          ],
        });
      }
    }
  );

  it('hands the migration proxy its GitHub relay read only in staging', async () => {
    const entry = STS_GITHUB_RELAY_MIGRATION_PROXY_READ;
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
      await mintAsShipped('staging', 'migration-proxy', entry);
    } finally {
      spy.mockRestore();
    }
    expect(signed).toEqual([
      expect.objectContaining({
        environment: 'staging',
        workload: 'migration-proxy',
        request: { tokens: [{ audience: entry.audience, scope: entry.scope }] },
      }),
    ]);
    for (const [environment, workload] of [
      ['production', 'migration-proxy'],
      ['staging', 'web'],
      ['staging', 'ai-gateway'],
    ] as const) {
      expect(await mintAsShipped(environment, workload, entry)).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'audience_not_allowed' }],
      });
    }
  });
});

describe('canary denied probe', () => {
  it('refuses the web function the reserved probe under the shipped policies and registry, and audits it as token.denied', async () => {
    const result = await serveMint(env, config, {
      caller: {
        channel: 'http',
        workload: STS_DENIED_PROBE_WORKLOAD,
        identity: 'vercel',
        attestationExp: Math.floor(Date.now() / 1000) + 3600,
        claims: { provider: 'vercel' },
      },
      request: {
        tokens: [STS_DENIED_PROBE, { audience: 'usage-ingest', scope: 'usage-ingest:sts.canary' }],
      },
      waitUntil,
      authority: defaultMintAuthority,
    });
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.tokens[0]).toEqual({
      status: 'denied',
      ...STS_DENIED_PROBE,
      reason: STS_DENIED_PROBE_REASON,
    });
    // The denied probe does not affect the token the policy grants.
    expect(result.tokens[1]).toMatchObject({ status: 'issued', audience: 'usage-ingest' });

    const denials = await flushedDenials();
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({
      type: 'ai.kilo.sts.token.denied',
      data: {
        outcome: 'denied',
        outcomeDetail: 'audience_not_allowed',
        actor: { kind: 'service', id: 'web' },
        attributes: {
          channel: 'http',
          reason: 'audience_not_allowed',
          workload: 'web',
          audience: 'canary',
          scope: 'canary:denied-probe',
          count: 1,
        },
      },
    });
    expect(isStsDeniedProbe(denials[0].data.attributes)).toBe(true);
  });
});
