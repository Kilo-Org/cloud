import {
  STS_DENIED_PROBE,
  STS_DENIED_PROBE_REASON,
  STS_DENIED_PROBE_WORKLOAD,
  STS_WEB_USAGE_RECORD_REGION_HANDOFF,
  isStsDeniedProbe,
  type MintResult,
} from '@kilocode/sts-contracts';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDenial } from '../../src/audit/denials';
import { SecretsBroker, serveWorkerMint } from '../../src/broker';
import {
  TOKEN_SIGNER_RETRY_AFTER_SECONDS,
  TOKEN_SIGNER_SHARDS,
  TOKEN_SIGNER_SLOW_MS,
} from '../../src/constants';
import type { TokenSignerDO, TokenSignRequest, TokenSignResult } from '../../src/dos/TokenSignerDO';
import { handleRequest, mintResponse } from '../../src/http';
import { loadPolicies } from '../../src/policy/load';
import { defaultMintAuthority, serveMint, type MintAuthority } from '../../src/tokens/mint';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env } from './test-env';
import {
  SENDERS,
  audiences,
  authority,
  entries,
  flushedDenials,
  issuedRows,
  mint,
  mintAsShipped,
  pending,
  refusalReason,
  waitUntil,
} from './mint-support';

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
  expect(await mintAsShipped('production', 'web', entry)).toEqual({
    status: 'unavailable',
    retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
  });
  expect(await mintAsShipped('staging', 'web', entry)).toMatchObject({
    status: 'ok',
    tokens: [{ ...entry, status: 'denied', reason: 'scope_not_allowed' }],
  });
});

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

describe('phase 2 C1 mints under the shipped policies', () => {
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

  it.each([STS_WEB_USAGE_RECORD_REGION_HANDOFF])(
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
});
