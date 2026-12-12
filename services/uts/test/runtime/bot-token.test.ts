import { createExecutionContext } from 'cloudflare:test';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  BotTokenResponseSchema,
  gatewayCiBotAccountId,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KWF_BOT_POLICIES,
  KWF_FACTORY_CONTROL_ACCOUNT_ID,
  UTS_AUTHORITY_SCOPE,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_BOT_TOKEN_PATH,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_INTERNAL_BOT_ACCOUNT_PATH,
  UtsAccessTokenClaimsSchema,
  UTS_EXCHANGE_LIMITS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { FEED_REFRESH_AFTER_MS, type JwksSource, createVerifier } from '@kilocode/verify';
import { SignJWT, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyGatewayUtsAccess } from '../../../../packages/web-shared/src/lib/ai-gateway/handlers/gateway-uts-access';
import {
  type BotTokenPolicy,
  BotTokenPolicySchema,
  botTokenPolicies,
} from '../../src/bot-token/policy';
import { handleInternalBotAccount } from '../../src/bot-token/ci-account';
import { type BotTokenDeps, handleBotTokenRequest } from '../../src/bot-token/route';
import type { BotTokenAccess, BotTokenInput, BotTokenResult } from '../../src/bot-token/store';
import { exchangeRetryAfter, newExchangeWindows } from '../../src/exchange/limits';
import * as identity from '../../src/db/client';
import { handleRequest, type MintOptions } from '../../src/http';
import { resetOrgsDirectoryCache } from '../../src/sso-authority/cache';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { type SignerAccess, signerAccess } from '../../src/token/mint';
import { storeFailure } from './oauth-support';
import { keySet, utsFeed } from './support';
import { config, env } from './test-env';

/**
 * The bot-token mint at `POST /internal/bot-tokens` (src/bot-token/route.ts): STS tokens signed by
 * an Ed25519 key the test serves as the local STS key set to the deployed caller check, a
 * recording bot-token store, and the test pool's real signer objects for the issued token, which
 * `@kilocode/verify` then checks for its one audience.
 */

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const BOT = 'bot-internal-bouncer-watch';
const WORKLOAD = 'bouncer-watch';
const ORGANIZATIONS_READ = 'kilo-api:organizations.read';

const policy: BotTokenPolicy = BotTokenPolicySchema.parse({
  workload: WORKLOAD,
  account: BOT,
  org: ORG,
  scopes: [KILO_GATEWAY_INFERENCE_SCOPE, ORGANIZATIONS_READ],
  lifetimeSeconds: 3600,
});

const STS_KID = 'sts-test-0';
const stsPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const stsJwks: JwksSource = async () => ({
  body: {
    keys: [{ ...(await exportJWK(stsPair.publicKey)), kid: STS_KID, alg: 'EdDSA', use: 'sig' }],
  },
  age: null,
  oldestAge: null,
});
const unreachable: JwksSource = async () => {
  throw new Error('connection refused');
};

/** An STS service token of `workload` for audience `uts` and `scope`, as STS signs it. */
async function stsToken(workload: string, scope: string = UTS_BOT_TOKEN_MINT_SCOPE) {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ client_id: workload, req: workload, scope, env: 'development' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: STS_KID })
    .setIssuer(LOCAL_STS_ISSUER)
    .setAudience('uts')
    .setSubject(`service:${workload}`)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(stsPair.privateKey);
}

/** A bot-token store that answers `result` and records every call. */
function recordingStore(
  result: () => Promise<BotTokenResult> = async () => ({
    outcome: 'issued',
    tokenId: crypto.randomUUID(),
  })
) {
  const calls: BotTokenInput[] = [];
  const access: BotTokenAccess = work =>
    work({
      mint: async input => {
        calls.push(input);
        return await result();
      },
    });
  return { access, calls };
}

const unexpectedSigner: SignerAccess = async () => {
  throw new Error('unexpected signer call');
};

function deps(overrides: Partial<BotTokenDeps> = {}, jwks: JwksSource = stsJwks): BotTokenDeps {
  return {
    config,
    callers: deployedStsCallers(config, createExecutionContext(), () => jwks).botTokenCallers,
    scopes: utsScopeEntry,
    sign: signerAccess(env, config),
    mint: { status: 'on', policies: [policy], store: recordingStore().access },
    nowSeconds: () => Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

function mintRequest(body: unknown, token: string | null, method = 'POST'): Request {
  return new Request(`${config.endpoints.issuer}${UTS_BOT_TOKEN_PATH}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
}

const gatewayBody = { account: BOT, audience: 'kilo-gateway', scope: KILO_GATEWAY_INFERENCE_SCOPE };

async function errorOf(response: Response): Promise<unknown> {
  return await response.json();
}

function stubActiveBotDatabase() {
  const tx = {
    execute: async () => ({ rows: [{ locked: true }] }),
    select: () => ({
      from: () => ({
        where: () =>
          Object.assign(Promise.resolve([{ accountStatus: 'active', revoked: false }]), {
            limit: async () => [],
          }),
      }),
    }),
  } as unknown as identity.UtsDb;
  const store = new identity.IdentityStore(new pg.Client());
  const transaction = vi.spyOn(store, 'transaction').mockImplementation(async work => work(tx));
  const access = vi
    .spyOn(identity, 'withIdentityStore')
    .mockImplementation(async (_connectionString, _context, work) => work(store));
  return () => {
    access.mockRestore();
    transaction.mockRestore();
  };
}

async function workerMint(ports: AuthorityPorts) {
  const callers = deployedStsCallers(config, createExecutionContext(), () => stsJwks);
  const options: MintOptions = {
    authorizationHandoff: null,
    signer: signerAccess(env, config),
    scopes: utsScopeEntry,
    recordingMailer: null,
    serviceTokens: callers.serviceTokens,
    botTokenCallers: callers.botTokenCallers,
    runtimeDelegationCallers: callers.runtimeDelegationCallers,
    metadataFetcher: async () => {
      throw new Error('unexpected metadata fetch');
    },
    stsCallers: null,
    orgsDirectory: ports.orgs,
    ssoAuthority: ports.sso,
  };
  const token = await stsToken(WORKLOAD);
  const configured = { ...env, BOT_TOKEN_POLICIES: JSON.stringify([policy]) };
  return () =>
    handleRequest(mintRequest(gatewayBody, token), configured, createExecutionContext(), options);
}

afterEach(() => {
  resetOrgsDirectoryCache();
  resetStsCallerVerifier();
  vi.useRealTimers();
});

it('provisions a fixed internal bot for the signed Web caller and exact scope', async () => {
  const ensure = vi.fn(async () => ({
    outcome: 'ensured' as const,
    accountCreated: true,
    membershipCreated: true,
  }));
  const verify = vi.fn(
    deployedStsCallers(config, createExecutionContext(), () => stsJwks).serviceTokens
  );
  const invoke = async (workload: string, scope: string, body: unknown) =>
    handleInternalBotAccount(
      new Request(`${config.endpoints.issuer}${UTS_INTERNAL_BOT_ACCOUNT_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await stsToken(workload, scope)}` },
        body: JSON.stringify(body),
      }),
      verify,
      ensure
    );

  expect(
    (await invoke(WORKLOAD, UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE, { bot: 'benchmark' })).status
  ).toBe(403);
  expect((await invoke('web', UTS_AUTHORITY_SCOPE, { bot: 'benchmark' })).status).toBe(403);
  for (const body of [
    { bot: 'other' },
    { bot: 'benchmark', organizationId: ORG },
    { bot: 'benchmark', role: 'owner' },
    { account: 'bot-internal-benchmark' },
  ]) {
    expect((await invoke('web', UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE, body)).status).toBe(400);
  }
  expect(ensure).not.toHaveBeenCalled();
  const response = await invoke('web', UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE, {
    bot: 'bouncer-watch',
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    outcome: 'ensured',
    accountCreated: true,
    membershipCreated: true,
  });
  expect(ensure.mock.calls).toEqual([['bouncer-watch']]);
});

async function receiverVerifiers() {
  const feed = await utsFeed();
  const tokenKeys = (await keySet()).keys;
  const verifierFor = (audience: string) =>
    createVerifier({
      audience,
      environment: 'development',
      resourceMetadataUrl: `${config.endpoints.issuer}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: config.endpoints.issuer,
        jwks: async () => ({ body: { keys: [...tokenKeys, feed.key] }, age: 0, oldestAge: 0 }),
        scopeRegistry: (registryAudience, scope) => {
          const entry = utsScopeEntry(scope);
          return entry?.audience === registryAudience ? entry : null;
        },
        revocation: feed.source,
      },
    });
  return { feed, verifierFor };
}

it.each([
  ['ci-kilocode-docs-sync', 600],
  ['ci-kilo-bench-eval', 3600],
] as const)('mints for the pinned %s account in the Kilo payer', async (workload, ttl) => {
  const org = KILO_CI_BOT_PAYER_ORGANIZATION_ID;
  const account = gatewayCiBotAccountId(workload);
  const store = recordingStore();
  const policies = botTokenPolicies(
    {
      BOT_TOKEN_POLICIES: JSON.stringify([
        {
          workload,
          account,
          org,
          scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
          lifetimeSeconds: ttl,
        },
      ]),
    },
    utsScopeEntry
  );
  if (policies.status !== 'on') throw new Error('CI bot policy did not load');
  const ports = deps({ mint: { ...policies, store: store.access } });
  const token = await stsToken(workload);
  const body = { audience: 'kilo-gateway', scope: KILO_GATEWAY_INFERENCE_SCOPE };
  expect(
    (await handleBotTokenRequest(mintRequest({ ...body, account }, token), ports)).status
  ).toBe(400);
  expect(store.calls).toEqual([]);
  const response = await handleBotTokenRequest(mintRequest(body, token), ports);
  expect(response.status).toBe(200);
  const receipt = BotTokenResponseSchema.parse(await response.json());
  expect(decodeJwt(receipt.access_token)).toMatchObject({ sub: account, org, bot_user: true });
  expect(receipt.expires_in).toBe(ttl);
  const { verifierFor } = await receiverVerifiers();
  const verifier = verifierFor(body.audience);
  const ctx = createExecutionContext();
  const verify = (requestedOrganizationId: string | null) =>
    verifyGatewayUtsAccess(`Bearer ${receipt.access_token}`, verifier, ctx, {
      allowCi: true,
      requestedOrganizationId,
    });
  expect(await verify(null)).toMatchObject({ kind: 'uts-ci-bot', organizationId: org });
  expect(await verify(crypto.randomUUID())).toMatchObject({ status: 403, error: 'org_mismatch' });
});

it('serves CI bot provisioning only at the internal bot route', async () => {
  const callers = deployedStsCallers(config, createExecutionContext(), () => stsJwks);
  const options = {
    authorizationHandoff: null,
    signer: unexpectedSigner,
    scopes: utsScopeEntry,
    recordingMailer: null,
    serviceTokens: callers.serviceTokens,
    botTokenCallers: callers.botTokenCallers,
    runtimeDelegationCallers: callers.runtimeDelegationCallers,
    metadataFetcher: async () => {
      throw new Error('unexpected metadata fetch');
    },
    stsCallers: null,
  };
  const token = await stsToken('web', UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE);
  const provision = (target: typeof env, path: string, body: unknown) =>
    handleRequest(
      new Request(`${config.endpoints.issuer}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      target,
      createExecutionContext(),
      options
    );
  // The test identity store points at an unreachable database: admission shows as 503, never 403.
  expect(
    (await provision(env, UTS_INTERNAL_BOT_ACCOUNT_PATH, { bot: 'ci-kilo-bench-eval' })).status
  ).toBe(503);
  expect(
    (await provision(env, '/internal/ci-bot-account', { bot: 'ci-kilo-bench-eval' })).status
  ).toBe(404);
});

describe('the bot-token mint', () => {
  it('mints one token for a listed workload: the bot account, one audience, one scope, bot_user', async () => {
    const store = recordingStore();
    const response = await handleBotTokenRequest(
      mintRequest(gatewayBody, await stsToken(WORKLOAD)),
      deps({ mint: { status: 'on', policies: [policy], store: store.access } })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = BotTokenResponseSchema.parse(await response.json());
    expect(body).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      audience: 'kilo-gateway',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
    expect(store.calls).toEqual([
      {
        environment: 'development',
        workload: WORKLOAD,
        accountId: BOT,
        orgId: ORG,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        lifetimeSeconds: 3600,
      },
    ]);
    const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token));
    expect(claims).toMatchObject({
      iss: config.endpoints.issuer,
      aud: 'kilo-gateway',
      sub: BOT,
      client_id: WORKLOAD,
      req: WORKLOAD,
      org: ORG,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      env: 'development',
      bot_user: true,
    });
    expect(claims.exp - claims.iat).toBe(3600);
    expect(claims).not.toHaveProperty('sid');
    expect(claims).not.toHaveProperty('act');
  });

  it('mints for a per-organization product bot account the policy names exactly', async () => {
    const account = `bot-webhook-${ORG}`;
    const store = recordingStore();
    const response = await handleBotTokenRequest(
      mintRequest(
        { account, audience: 'kilo-gateway', scope: KILO_GATEWAY_INFERENCE_SCOPE },
        await stsToken(WORKLOAD)
      ),
      deps({
        mint: {
          status: 'on',
          policies: [{ ...policy, account }],
          store: store.access,
        },
      })
    );
    expect(response.status).toBe(200);
    const body = BotTokenResponseSchema.parse(await response.json());
    expect(UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token)).sub).toBe(account);
    expect(store.calls.map(call => call.accountId)).toEqual([account]);
  });

  it('serves the production Benchmark policy on exactly its four scopes, for its bot alone', async () => {
    const benchmark = 'auto-routing-benchmark';
    const account = 'bot-internal-benchmark';
    const destinations = [
      ['kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE],
      ['kilo-gateway', KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE],
      ['kilo-api', KILO_API_BENCHMARK_CATALOG_SCOPE],
      ['kilo-api', KILO_API_AUTO_ROUTING_READ_SCOPE],
    ] as const;
    // The production value in wrangler.jsonc, pinned there by test/repo/worker-configs.test.ts.
    const configured = botTokenPolicies(
      {
        BOT_TOKEN_POLICIES: JSON.stringify([
          {
            workload: benchmark,
            account,
            org: ORG,
            scopes: destinations.map(([, scope]) => scope),
            lifetimeSeconds: 600,
          },
        ]),
      },
      utsScopeEntry
    );
    expect(configured.status).toBe('on');
    if (configured.status !== 'on') throw new Error('Invalid fixture bot policy');
    const store = recordingStore();
    const route = deps({ mint: { ...configured, store: store.access } });
    const token = await stsToken(benchmark);
    for (const [audience, scope] of destinations) {
      const response = await handleBotTokenRequest(
        mintRequest({ account, audience, scope }, token),
        route
      );
      expect(response.status).toBe(200);
      const body = BotTokenResponseSchema.parse(await response.json());
      expect(body.audience).toBe(audience);
      expect(body.scope).toBe(scope);
      expect(body.expires_in).toBeLessThanOrEqual(600);
      expect(decodeJwt(body.access_token)).toMatchObject({
        aud: audience,
        scope,
        sub: account,
        org: ORG,
        req: benchmark,
        client_id: benchmark,
        bot_user: true,
      });
    }
    const otherScope = await handleBotTokenRequest(
      mintRequest({ account, audience: 'kilo-api', scope: ORGANIZATIONS_READ }, token),
      route
    );
    expect(otherScope.status).toBe(400);
    const otherAccount = await handleBotTokenRequest(
      mintRequest({ ...gatewayBody, account: BOT }, token),
      route
    );
    expect(otherAccount.status).toBe(403);
    for (const workload of [WORKLOAD, 'web']) {
      const otherWorkload = await handleBotTokenRequest(
        mintRequest({ ...gatewayBody, account }, await stsToken(workload)),
        route
      );
      expect(otherWorkload.status).toBe(403);
    }
    expect(store.calls.map(call => call.scope)).toEqual(destinations.map(([, scope]) => scope));
  });

  it('serves the production Watch policy on exactly its two scopes beside the unchanged Benchmark policy', async () => {
    const benchmark = 'auto-routing-benchmark';
    const benchmarkAccount = 'bot-internal-benchmark';
    const benchmarkPolicy = {
      workload: benchmark,
      account: benchmarkAccount,
      org: ORG,
      scopes: [
        KILO_GATEWAY_INFERENCE_SCOPE,
        KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
        KILO_API_BENCHMARK_CATALOG_SCOPE,
        KILO_API_AUTO_ROUTING_READ_SCOPE,
      ],
      lifetimeSeconds: 600,
    };
    const watchPolicy = {
      workload: WORKLOAD,
      account: BOT,
      org: ORG,
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_API_WATCH_CATALOG_SCOPE],
      lifetimeSeconds: 600,
    };
    const load = (policies: unknown[]) => {
      const loaded = botTokenPolicies(
        { BOT_TOKEN_POLICIES: JSON.stringify(policies) },
        utsScopeEntry
      );
      if (loaded.status !== 'on') throw new Error('Invalid fixture bot policy');
      return loaded;
    };
    const watchToken = await stsToken(WORKLOAD);
    const destinations = [
      ['kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE],
      ['kilo-api', KILO_API_WATCH_CATALOG_SCOPE],
    ] as const;

    // Without the Watch entry, today's production list, Watch gets no token and no statement runs.
    const offStore = recordingStore();
    const off = deps({
      mint: { ...load([benchmarkPolicy]), store: offStore.access },
      sign: unexpectedSigner,
    });
    for (const [audience, scope] of destinations) {
      const refused = await handleBotTokenRequest(
        mintRequest({ account: BOT, audience, scope }, watchToken),
        off
      );
      expect(refused.status).toBe(403);
      expect(await errorOf(refused)).toEqual({ error: 'insufficient_scope' });
    }
    expect(offStore.calls).toEqual([]);

    // The production value in wrangler.jsonc, pinned there by test/repo/worker-configs.test.ts.
    const store = recordingStore();
    const route = deps({ mint: { ...load([benchmarkPolicy, watchPolicy]), store: store.access } });
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (const [audience, scope] of destinations) {
      const response = await handleBotTokenRequest(
        mintRequest({ account: BOT, audience, scope }, watchToken),
        route
      );
      expect(response.status).toBe(200);
      const body = BotTokenResponseSchema.parse(await response.json());
      expect(body).toMatchObject({ audience, scope, expires_in: 600 });
      const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token));
      expect(claims).toMatchObject({
        aud: audience,
        scope,
        sub: BOT,
        org: ORG,
        client_id: WORKLOAD,
        req: WORKLOAD,
        bot_user: true,
      });
      expect(claims.exp - claims.iat).toBe(600);
      expect(claims.iat).toBeGreaterThanOrEqual(nowSeconds);
      for (const claim of ['sid', 'act', 'auth_time', 'amr']) {
        expect(claims).not.toHaveProperty(claim);
      }
    }
    expect(store.calls).toEqual(
      destinations.map(([, scope]) => ({
        environment: 'development',
        workload: WORKLOAD,
        accountId: BOT,
        orgId: ORG,
        scope,
        lifetimeSeconds: 600,
      }))
    );

    const answer = async (body: unknown, token: string) => {
      const response = await handleBotTokenRequest(mintRequest(body, token), route);
      return { status: response.status, body: await errorOf(response) };
    };
    // Another scope: the profile, a Benchmark catalog, or any organization read.
    for (const [audience, scope] of [
      ['kilo-api', KILO_API_PROFILE_READ_SCOPE],
      ['kilo-api', KILO_API_BENCHMARK_CATALOG_SCOPE],
      ['kilo-gateway', KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE],
      ['kilo-api', KILO_API_AUTO_ROUTING_READ_SCOPE],
      ['kilo-api', ORGANIZATIONS_READ],
    ]) {
      expect(await answer({ account: BOT, audience, scope }, watchToken)).toMatchObject({
        status: 400,
        body: { error: 'invalid_scope' },
      });
    }
    // The catalog scope at the Gateway audience.
    expect(
      await answer(
        { account: BOT, audience: 'kilo-gateway', scope: KILO_API_WATCH_CATALOG_SCOPE },
        watchToken
      )
    ).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
    // Another account: Watch cannot mint as the Benchmark bot, nor Benchmark as the Watch bot.
    expect(
      await answer(
        {
          account: benchmarkAccount,
          audience: 'kilo-gateway',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        },
        watchToken
      )
    ).toEqual({
      status: 403,
      body: { error: 'access_denied', error_description: 'unknown_account' },
    });
    const benchmarkToken = await stsToken(benchmark);
    expect(
      await answer(
        { account: BOT, audience: 'kilo-api', scope: KILO_API_WATCH_CATALOG_SCOPE },
        benchmarkToken
      )
    ).toEqual({
      status: 403,
      body: { error: 'access_denied', error_description: 'unknown_account' },
    });
    // Another workload, or the Watch workload with an STS token for another scope.
    for (const token of [await stsToken('web'), await stsToken('intruder')]) {
      expect(await answer(gatewayBody, token)).toEqual({
        status: 403,
        body: { error: 'insufficient_scope' },
      });
    }
    expect((await answer(gatewayBody, await stsToken(WORKLOAD, UTS_AUTHORITY_SCOPE))).status).toBe(
      403
    );
    expect(store.calls).toHaveLength(destinations.length);

    // The Benchmark policy keeps its four scopes.
    for (const scope of benchmarkPolicy.scopes) {
      const entry = utsScopeEntry(scope);
      if (entry === null) throw new Error('unregistered benchmark scope');
      const response = await handleBotTokenRequest(
        mintRequest({ account: benchmarkAccount, audience: entry.audience, scope }, benchmarkToken),
        route
      );
      expect(response.status).toBe(200);
      expect(
        decodeJwt(BotTokenResponseSchema.parse(await response.json()).access_token)
      ).toMatchObject({ sub: benchmarkAccount, client_id: benchmark, scope });
    }
  });

  it('serves the per-workload KWF policies with 3600s inference and 600s capped Web scopes, refusing cross-workload mints', async () => {
    const kwfPolicies = KWF_BOT_POLICIES.map(policy => ({
      workload: policy.workload,
      account: policy.account,
      org: policy.org,
      scopes: [...policy.scopes],
      lifetimeSeconds: policy.lifetimeSeconds,
    }));
    const loaded = botTokenPolicies(
      { BOT_TOKEN_POLICIES: JSON.stringify(kwfPolicies) },
      utsScopeEntry
    );
    if (loaded.status !== 'on') throw new Error(`Invalid KWF policies: ${loaded.status}`);

    const store = recordingStore();
    const route = deps({ mint: { ...loaded, store: store.access } });
    const workloadTokens = new Map<string, string>();
    const tokenFor = async (workload: string) => {
      let token = workloadTokens.get(workload);
      if (!token) {
        token = await stsToken(workload);
        workloadTokens.set(workload, token);
      }
      return token;
    };

    let expectedStoreCalls = 0;
    for (const policy of KWF_BOT_POLICIES) {
      const callerToken = await tokenFor(policy.workload);
      for (const scope of policy.scopes) {
        const audience = scope.startsWith('kilo-gateway:') ? 'kilo-gateway' : 'kilo-api';
        const expectedLifetime = audience === 'kilo-gateway' ? 3600 : 600;
        const res = await handleBotTokenRequest(
          mintRequest({ account: policy.account, audience, scope }, callerToken),
          route
        );
        expect(res.status).toBe(200);
        const body = BotTokenResponseSchema.parse(await res.json());
        expect(body).toMatchObject({ audience, scope, expires_in: expectedLifetime });
        const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token));
        expect(claims).toMatchObject({
          sub: policy.account,
          org: policy.org,
          client_id: policy.workload,
          req: policy.workload,
          bot_user: true,
        });
        expect(claims.exp - claims.iat).toBe(expectedLifetime);
        expectedStoreCalls += 1;
      }
    }

    expect(store.calls).toHaveLength(expectedStoreCalls);

    // Cross-workload and scope isolation: kwf-dashboard cannot mint inference for work-items,
    // kwf-drain cannot mint usage or dispatch, and unknown accounts or non-KWF workloads fail closed before any store call.
    const deniedDashboardInference = await handleBotTokenRequest(
      mintRequest(
        {
          account: 'bot-internal-kwf-factory-work-items',
          audience: 'kilo-gateway',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        },
        await tokenFor('kwf-dashboard')
      ),
      route
    );
    expect(deniedDashboardInference.status).toBe(400);
    expect(await errorOf(deniedDashboardInference)).toMatchObject({ error: 'invalid_scope' });

    const deniedDrainUsage = await handleBotTokenRequest(
      mintRequest(
        {
          account: KWF_FACTORY_CONTROL_ACCOUNT_ID,
          audience: 'kilo-api',
          scope: KILO_API_UTS_SCOPES.usageAnalyticsSelfRead,
        },
        await tokenFor('kwf-drain')
      ),
      route
    );
    expect(deniedDrainUsage.status).toBe(400);
    expect(await errorOf(deniedDrainUsage)).toMatchObject({ error: 'invalid_scope' });

    const deniedJanitorCrossBot = await handleBotTokenRequest(
      mintRequest(
        {
          account: 'bot-internal-kwf-security-janitors',
          audience: 'kilo-gateway',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        },
        await tokenFor('kwf-janitor')
      ),
      route
    );
    expect(deniedJanitorCrossBot.status).toBe(403);
    expect(await errorOf(deniedJanitorCrossBot)).toEqual({
      error: 'access_denied',
      error_description: 'unknown_account',
    });

    const deniedWorkload = await handleBotTokenRequest(
      mintRequest(
        {
          account: KWF_FACTORY_CONTROL_ACCOUNT_ID,
          audience: 'kilo-gateway',
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        },
        await stsToken('web')
      ),
      route
    );
    expect(deniedWorkload.status).toBe(403);
    expect(await errorOf(deniedWorkload)).toEqual({ error: 'insufficient_scope' });
    expect(store.calls).toHaveLength(expectedStoreCalls);
  });

  it('caps a scope that is not PAT-eligible at its registered lifetime', async () => {
    const store = recordingStore();
    const response = await handleBotTokenRequest(
      mintRequest(
        { account: BOT, audience: 'kilo-api', scope: ORGANIZATIONS_READ },
        await stsToken(WORKLOAD)
      ),
      deps({ mint: { status: 'on', policies: [policy], store: store.access } })
    );
    expect(response.status).toBe(200);
    expect(BotTokenResponseSchema.parse(await response.json()).expires_in).toBe(600);
    expect(store.calls.map(call => call.lifetimeSeconds)).toEqual([600]);
  });

  it('refuses a missing token, an STS token for another scope and a workload without a policy, before any statement', async () => {
    const store = recordingStore();
    const routeDeps = deps({
      mint: { status: 'on', policies: [policy], store: store.access },
      sign: unexpectedSigner,
    });
    const missing = await handleBotTokenRequest(mintRequest(gatewayBody, null), routeDeps);
    expect(missing.status).toBe(401);
    expect(missing.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"');

    const wrongScope = await handleBotTokenRequest(
      mintRequest(gatewayBody, await stsToken(WORKLOAD, UTS_AUTHORITY_SCOPE)),
      routeDeps
    );
    expect(wrongScope.status).toBe(403);
    expect(wrongScope.headers.get('WWW-Authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${UTS_BOT_TOKEN_MINT_SCOPE}"`
    );

    for (const workload of ['intruder', 'web']) {
      const unknown = await handleBotTokenRequest(
        mintRequest(gatewayBody, await stsToken(workload)),
        routeDeps
      );
      expect(unknown.status).toBe(403);
      expect(await errorOf(unknown)).toEqual({ error: 'insufficient_scope' });
      expect(unknown.headers.get('WWW-Authenticate')).toBeNull();
    }
    expect(store.calls).toEqual([]);
  });

  it('refuses a malformed body, a wrong audience, an unknown bot account and a scope the policy lacks, before any statement', async () => {
    const store = recordingStore();
    const routeDeps = deps({
      mint: { status: 'on', policies: [policy], store: store.access },
      sign: unexpectedSigner,
    });
    const token = await stsToken(WORKLOAD);
    const answer = async (body: unknown) => {
      const response = await handleBotTokenRequest(mintRequest(body, token), routeDeps);
      return { status: response.status, body: await errorOf(response) };
    };
    expect(await answer({ ...gatewayBody, extra: true })).toMatchObject({
      status: 400,
      body: { error: 'invalid_request' },
    });
    expect(await answer({ ...gatewayBody, account: 'oauth/human-user' })).toMatchObject({
      status: 400,
      body: { error: 'invalid_request' },
    });
    expect(await answer({ ...gatewayBody, audience: 'kilo-api' })).toMatchObject({
      status: 400,
      body: { error: 'invalid_target' },
    });
    expect(await answer({ ...gatewayBody, account: 'bot-internal-other' })).toEqual({
      status: 403,
      body: { error: 'access_denied', error_description: 'unknown_account' },
    });
    for (const scope of ['kilo-api:notifications.read', 'kilo-api:unregistered']) {
      expect(await answer({ account: BOT, audience: 'kilo-api', scope })).toMatchObject({
        status: 400,
        body: { error: 'invalid_scope' },
      });
    }
    expect(store.calls).toEqual([]);
  });

  it('refuses a blocked bot account and a bot outside its organization without signing', async () => {
    for (const outcome of ['account_inactive', 'membership_denied'] as const) {
      const store = recordingStore(async () => ({ outcome }));
      const response = await handleBotTokenRequest(
        mintRequest(gatewayBody, await stsToken(WORKLOAD)),
        deps({
          mint: { status: 'on', policies: [policy], store: store.access },
          sign: unexpectedSigner,
        })
      );
      expect(response.status).toBe(403);
      expect(await errorOf(response)).toEqual({
        error: 'access_denied',
        error_description: outcome,
      });
      expect(store.calls).toHaveLength(1);
    }
  });

  it('is not offered without policies or with a broken policy list, and takes only POST', async () => {
    const token = await stsToken(WORKLOAD);
    for (const mint of [
      { status: 'off' },
      { status: 'misconfigured', problems: ['BOT_TOKEN_POLICIES is not JSON'] },
    ] as const) {
      const response = await handleBotTokenRequest(mintRequest(gatewayBody, token), deps({ mint }));
      expect(response.status).toBe(404);
    }
    const get = await handleBotTokenRequest(mintRequest(null, token, 'GET'), deps());
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
  });

  it('answers 503 with Retry-After while a dependency fails, and 500 for a failure no retry fixes', async () => {
    const token = await stsToken(WORKLOAD);
    const statusOf = async (routeDeps: BotTokenDeps) =>
      (await handleBotTokenRequest(mintRequest(gatewayBody, token), routeDeps)).status;

    const keySetDown = await handleBotTokenRequest(
      mintRequest(gatewayBody, token),
      deps({}, unreachable)
    );
    expect(keySetDown.status).toBe(503);
    expect(Number(keySetDown.headers.get('Retry-After'))).toBeGreaterThan(0);
    resetStsCallerVerifier();

    const unbound = await handleBotTokenRequest(
      mintRequest(gatewayBody, token),
      deps({ mint: { status: 'on', policies: [policy], store: null } })
    );
    expect(unbound.status).toBe(503);
    expect(unbound.headers.get('Retry-After')).toBe('60');

    const failing =
      (failure: 'retryable' | 'permanent'): BotTokenAccess =>
      async () => {
        throw storeFailure(failure);
      };
    expect(
      await statusOf(
        deps({ mint: { status: 'on', policies: [policy], store: failing('retryable') } })
      )
    ).toBe(503);
    expect(
      await statusOf(
        deps({ mint: { status: 'on', policies: [policy], store: failing('permanent') } })
      )
    ).toBe(500);
    expect(await statusOf(deps({ sign: async () => ({ status: 'unavailable' }) }))).toBe(503);
    expect(await statusOf(deps({ sign: async () => ({ status: 'misconfigured' }) }))).toBe(500);
  });

  it('is served by the mint Worker from BOT_TOKEN_POLICIES, and not at all without it', async () => {
    const callers = deployedStsCallers(config, createExecutionContext(), () => stsJwks);
    const options = {
      authorizationHandoff: null,
      signer: unexpectedSigner,
      scopes: utsScopeEntry,
      recordingMailer: null,
      serviceTokens: callers.serviceTokens,
      botTokenCallers: callers.botTokenCallers,
      runtimeDelegationCallers: callers.runtimeDelegationCallers,
      metadataFetcher: async () => {
        throw new Error('unexpected metadata fetch');
      },
      stsCallers: null,
    };
    const token = await stsToken(WORKLOAD);
    // A scope the policy lacks: refused after the policy and caller checks, before the statement.
    const lacking = { account: BOT, audience: 'kilo-api', scope: 'kilo-api:notifications.read' };
    const configured = { ...env, BOT_TOKEN_POLICIES: JSON.stringify([policy]) };
    const served = await handleRequest(
      mintRequest(lacking, token),
      configured,
      createExecutionContext(),
      options
    );
    expect(served.status).toBe(400);
    expect(await errorOf(served)).toMatchObject({ error: 'invalid_scope' });
    const intruder = await handleRequest(
      mintRequest(lacking, await stsToken('intruder')),
      configured,
      createExecutionContext(),
      options
    );
    expect(intruder.status).toBe(403);
    const off = await handleRequest(
      mintRequest(lacking, token),
      env,
      createExecutionContext(),
      options
    );
    expect(off.status).toBe(404);
  });

  it('refuses the next HTTP mint after membership ends on a warm Worker', async () => {
    const restore = stubActiveBotDatabase();
    try {
      let member = true;
      const mint = await workerMint({
        orgs: async () => ({
          outcome: 'ok',
          organizations: member
            ? [{ id: ORG, name: 'Test org', role: 'member', ssoEnforcement: 'off' }]
            : [],
        }),
        sso: async () => ({ outcome: 'retry' }),
      });
      expect((await mint()).status).toBe(200);
      member = false;
      const response = await mint();
      expect(response.status).toBe(403);
      expect(await errorOf(response)).toMatchObject({ error_description: 'membership_denied' });
    } finally {
      restore();
    }
  });

  it('ignores a WorkOS outage but returns 503 for a membership-directory outage', async () => {
    const restore = stubActiveBotDatabase();
    try {
      let directoryAvailable = true;
      const mint = await workerMint({
        orgs: async () =>
          directoryAvailable
            ? {
                outcome: 'ok',
                organizations: [
                  { id: ORG, name: 'Test org', role: 'member', ssoEnforcement: 'required' },
                ],
              }
            : { outcome: 'retry' },
        sso: async () => ({ outcome: 'retry' }),
      });
      expect((await mint()).status).toBe(200);
      directoryAvailable = false;
      const response = await mint();
      expect(response.status).toBe(503);
      expect(response.headers.has('Retry-After')).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('a minted bot token at a verifier', () => {
  /**
   * A bot token from the route and the real signer, and `@kilocode/verify` verifiers for the
   * gateway and the Kilo API over the real UTS token keys and `feed`. The clock is faked only
   * after issuance, since the signer objects check `iat` against the real clock.
   */
  async function issuedTokenAndVerifiers() {
    const response = await handleBotTokenRequest(
      mintRequest(gatewayBody, await stsToken(WORKLOAD)),
      deps()
    );
    expect(response.status).toBe(200);
    const token = BotTokenResponseSchema.parse(await response.json()).access_token;
    const { feed, verifierFor } = await receiverVerifiers();
    const background: Promise<unknown>[] = [];
    const verify = async (audience: string, scope: string) =>
      await verifierFor(audience).verify(
        `Bearer ${token}`,
        { issuer: 'uts', scope },
        { waitUntil: promise => background.push(promise), clientAddress: '203.0.113.7' }
      );
    const drain = async () => {
      await Promise.all(background.splice(0));
    };
    return { feed, verify, drain };
  }

  it('verifies for its one audience with the bot account as subject, and nowhere else', async () => {
    const { verify } = await issuedTokenAndVerifiers();
    const result = await verify('kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE);
    if (!result.ok) throw new Error(`gateway refused the bot token: ${result.reason}`);
    if (result.credential !== 'access_token') throw new Error('expected an access token');
    expect(result.caller).toMatchObject({ kind: 'user', subject: BOT, org: ORG, sessionId: null });
    expect(result.claims).toMatchObject({ bot_user: true, req: WORKLOAD });
    expect(await verify('kilo-api', ORGANIZATIONS_READ)).toMatchObject({ ok: false, status: 403 });
  });

  it('is refused once the bot account block reaches the verifier feed copy', async () => {
    const { feed, verify, drain } = await issuedTokenAndVerifiers();
    expect(await verify('kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE)).toMatchObject({ ok: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 1_000);
    // The entries `uts.apply_subject_operation` writes for an access block (test/db/bot-token.test.ts).
    const now = Date.now();
    feed.entries = [
      {
        kind: 'subject',
        id: BOT,
        revokedBefore: now,
        revokedAt: now,
        expiresAt: now + 70 * 60_000,
      },
      {
        kind: 'blocked_account',
        id: BOT,
        revokedBefore: null,
        revokedAt: now,
        expiresAt: now + 70 * 60_000,
      },
    ];
    vi.setSystemTime(Date.now() + FEED_REFRESH_AFTER_MS);
    await verify('kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE);
    await drain();
    expect(await verify('kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE)).toMatchObject({
      ok: false,
      status: 401,
    });
  });
});

it('charges the workload’s mint budget before the body or the store, and answers 429 past it', async () => {
  const store = recordingStore();
  const windows = newExchangeWindows();
  const ports = deps({
    mint: { status: 'on', policies: [policy], store: store.access },
    windows,
  });
  const token = await stsToken(WORKLOAD);
  // Spend all but the last mint of this minute's window.
  const now = Date.now();
  for (let spent = 1; spent < UTS_EXCHANGE_LIMITS.caller; spent += 1) {
    expect(exchangeRetryAfter(windows, 'caller', WORKLOAD, now)).toBeNull();
  }
  expect((await handleBotTokenRequest(mintRequest(gatewayBody, token), ports)).status).toBe(200);
  expect(store.calls).toHaveLength(1);
  const refused = await handleBotTokenRequest(mintRequest(gatewayBody, token), ports);
  expect(refused.status).toBe(429);
  expect(refused.headers.get('Retry-After')).not.toBeNull();
  expect(await refused.json()).toEqual({ error: 'slow_down', limit: 'caller' });
  expect(store.calls).toHaveLength(1);
});
