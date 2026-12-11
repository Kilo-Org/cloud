import {
  AuditEventSchema,
  JWKS_PATH,
  type BundleRequest,
  type BundleResult,
  type MintResult,
} from '@kilocode/sts-contracts';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { serveBundle, SecretsBroker } from '../../../src/broker';
import { TOKEN_SIGNER_SHARDS } from '../../../src/constants';
import { RefresherDO as StsRefresherDO } from '../../../src/dos/RefresherDO';
import { SignerDO as StsSignerDO, type ManagerJwks } from '../../../src/dos/SignerDO';
import { getBundleStub, getTokenSignerId } from '../../../src/dos/stubs';
import {
  TokenKeySetDO as StsTokenKeySetDO,
  type TokenKeySetRead,
} from '../../../src/dos/TokenKeySetDO';
import { TokenSignerDO as StsTokenSignerDO, type TokenJwks } from '../../../src/dos/TokenSignerDO';
import { MANAGER_JWKS_PATH, readConfig, type Env } from '../../../src/env';
import { handleRequest, MANAGER_WEBHOOK_PATH } from '../../../src/http';
import { IdentityVerifier } from '../../../src/identity/verify';
import { BundleDO as StsBundleDO } from '../../../src/dos/BundleDO';
import { servedMintAuthority, servedPolicies } from '../served-policies';
import { loadPolicies } from '../../../src/policy/load';
import type { MintAuthority } from '../../../src/tokens/mint';
import type { BuildBundleRequest, VersionedFillResult } from '../../../src/types';
import { createProvider, providerFetch, signToken } from '../../worker/support';

export { DenialDO, DeployTokenDO } from '../../../src/index';

export class BundleDO extends StsBundleDO {
  static override readonly policies = servedPolicies;
}

/** Calls into the key-set object and into the token signer shards' `getJwks`, in this runtime. */
const keySetCalls = { keySetRead: 0, shardGetJwks: 0 };

export class TokenKeySetDO extends StsTokenKeySetDO {
  override async read(revokedKids: readonly string[]): Promise<TokenKeySetRead> {
    keySetCalls.keySetRead += 1;
    return await super.read(revokedKids);
  }
}

export class TokenSignerDO extends StsTokenSignerDO {
  override async mint(...args: Parameters<StsTokenSignerDO['mint']>) {
    if (vercelMintProbe !== null) {
      StsTokenSignerDO.policyIndexOverride = vercelMintProbe.authority.policies;
      StsTokenSignerDO.scopeRegistryOverride = vercelMintProbe.authority.scopes;
      vercelMintProbe.signerCalls += 1;
      if (vercelMintProbe.signerDelayMs > 0) await scheduler.wait(vercelMintProbe.signerDelayMs);
    } else if (args[0]?.workload === 'sts-runtime-probe') {
      StsTokenSignerDO.policyIndexOverride = RUNTIME_AUTHORITY.policies;
      StsTokenSignerDO.scopeRegistryOverride = RUNTIME_AUTHORITY.scopes;
    } else {
      StsTokenSignerDO.policyIndexOverride = null;
      StsTokenSignerDO.scopeRegistryOverride = null;
    }
    try {
      return await super.mint(...args);
    } finally {
      StsTokenSignerDO.policyIndexOverride = null;
      StsTokenSignerDO.scopeRegistryOverride = null;
    }
  }
  override async getJwks(): Promise<TokenJwks> {
    keySetCalls.shardGetJwks += 1;
    return await super.getJwks();
  }

  issuedAudit() {
    return this.ctx.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
      .filter(event => event.type === 'ai.kilo.sts.token.issued');
  }
}

/**
 * Test-only Worker for test/runtime; never deployed. `BROKER` binds its own `ProbeBroker`
 * entrypoint with `props.caller`, so a bundle read is a real RPC call into STS's broker code;
 * `MINTER` binds `ProbeMinter` the same way for mint calls, and `SELF` sends real requests to STS's
 * own HTTP routes in this isolate. The Durable Object classes run in this isolate too, so the
 * counters below see their calls.
 */
type ProbeEnv = Omit<Env, 'STS_TOKEN_SIGNER_DO'> & {
  BROKER: Service<ProbeBroker>;
  MINTER: Service<ProbeMinter>;
  SELF: Fetcher;
  STS_TOKEN_SIGNER_DO: DurableObjectNamespace<TokenSignerDO>;
};

/** The shipped scope registry is empty, so the minter checks against this one. */
const RUNTIME_SCOPES = { 'runtime-target': { scopes: ['runtime-target:probe.read'] } };

const RUNTIME_AUTHORITY: MintAuthority = {
  scopes: RUNTIME_SCOPES,
  policies: loadPolicies(
    {
      'sts-runtime-probe.yaml': `
workload: sts-runtime-probe
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: ['runtime-target:probe.read']
`,
    },
    { scopeRegistry: RUNTIME_SCOPES }
  ),
};

export class ProbeMinter extends SecretsBroker {
  static override readonly mintAuthority = RUNTIME_AUTHORITY;
}

/** How long the signer, refresher and identity provider take to answer the calls STS caches. */
const SLOW_CALL_MS = 500;

/** How long the refresher takes to build a bundle for an empty bundle object. */
const SLOW_FILL_MS = 1_000;

/**
 * A delayed mint answers with a real token this long after it starts: 1 s past the 5 s signer
 * deadline, so the deadline answers first and, without it, the route issues the token.
 */
const DELAYED_SIGNER_MS = 6_000;

const FLY_ISSUER = 'https://oidc.fly.io/acme';

const FLY_POLICY = `
workload: fly-app
environments: [development]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-app
  appId: '2222'
secrets: [APP_SECRET]
`;

/** Calls into one slow dependency: how many started and how many answered. */
type Calls = { started: number; completed: number };

/**
 * The slow dependencies STS caches. Each one's first call never answers, as a call cancelled with
 * its request never settles for anyone awaiting it; later calls answer after `SLOW_CALL_MS`. So
 * when the second racer answers, `completed` shows its answer came from a call of its own.
 */
const calls = {
  jwks: { started: 0, completed: 0 },
  webhook: { started: 0, completed: 0 },
  identity: { started: 0, completed: 0 },
} satisfies Record<string, Calls>;

async function slowCall<T>(counter: Calls, answer: () => Promise<T>): Promise<T> {
  counter.started += 1;
  if (counter.started === 1) await Promise.withResolvers<never>().promise;
  await scheduler.wait(SLOW_CALL_MS);
  const value = await answer();
  counter.completed += 1;
  return value;
}

/** Bundles the refresher built for an empty bundle object. */
let fillsBuilt = 0;

/**
 * One Fly app's verifier, kept for the isolate the way http.ts keeps STS's, with a slow local
 * provider, and a token it accepts. Built by the request that starts a race, before either racer.
 */
let identity: { verifier: IdentityVerifier; token: string } | null = null;

/** A promise a request created and left pending when it ended (the warning control). */
let stranded: PromiseWithResolvers<void> | null = null;

/** Broker calls whose context was still open 1 s after they returned. */
let brokerOpenAfterReturn = 0;

export class ProbeBroker extends SecretsBroker {
  static override readonly mintAuthority = servedMintAuthority;

  override async getBundle(request: BundleRequest): Promise<BundleResult> {
    const result = await super.getBundle(request);
    // workerd cancels this timer when the call's context ends, so it fires only while a caller
    // still holds the call open.
    setTimeout(() => {
      brokerOpenAfterReturn += 1;
    }, 1_000);
    return result;
  }
}

/** STS's signer, slow to hand out its key set, so a request can end while the call is in flight. */
export class SignerDO extends StsSignerDO {
  override async getJwks(): Promise<ManagerJwks> {
    return await slowCall(calls.jwks, () => super.getJwks());
  }
}

/**
 * STS's refresher: slow to hand out the webhook secret, for the same reason, and building an
 * audit-relay bundle slowly without the manager, so a fill can outlive the broker's deadline.
 */
export class RefresherDO extends StsRefresherDO {
  static override readonly policies = servedPolicies;

  override async webhookSecret(): Promise<string> {
    return await slowCall(calls.webhook, () => super.webhookSecret());
  }

  override async buildBundleV2({ workload }: BuildBundleRequest): Promise<VersionedFillResult> {
    await scheduler.wait(SLOW_FILL_MS);
    fillsBuilt += 1;
    return {
      status: 'built',
      bundle: {
        workload,
        secrets: { AUDIT_RELAY_AXIOM_TOKEN: { value: 'axiom-token', version: 3, id: 'id-axiom' } },
        missing: ['AUDIT_RELAY_SLACK_WEBHOOK_PAGE'],
        fetchedAt: new Date().toISOString(),
        generation: 0,
        policyHash: await servedPolicies.workloadHash('development', workload),
        stale: false,
      },
    };
  }
}

async function readBundle(env: ProbeEnv): Promise<Response> {
  const config = readConfig(env);
  await getBundleStub(env, config, 'o11y').putBundleV2({
    workload: 'o11y',
    secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 7, id: 'id-ae' } },
    missing: [],
    fetchedAt: new Date().toISOString(),
    policyHash: await servedPolicies.workloadHash('development', 'o11y'),
    stale: false,
    generation: 1,
  });
  // A caller that never disposes what it received, then keeps working past the broker's timer.
  const result = await env.BROKER.getBundle({});
  const work = Promise.withResolvers<void>();
  setTimeout(work.resolve, 1_500);
  await work.promise;
  return Response.json({ status: result.status, brokerOpenAfterReturn });
}

/**
 * Reads the audit-relay bundle through `serveBundle`, with `deadlineMs` when given. The request
 * then ends, so a call STS stopped waiting for is cancelled on STS's side.
 */
async function readFilled(env: ProbeEnv, deadlineMs: string | null): Promise<Response> {
  const startedAt = Date.now();
  const result = await serveBundle(
    env,
    readConfig(env),
    'audit-relay',
    {},
    deadlineMs === null
      ? { channel: 'worker_rpc' }
      : { channel: 'worker_rpc', deadlineMs: Number(deadlineMs) }
  );
  return Response.json({
    status: result.status,
    secrets: result.status === 'ok' ? result.secrets : null,
    ms: Date.now() - startedAt,
    fillsBuilt,
  });
}

function routeRequest(env: ProbeEnv, route: string | null): Request {
  const issuer = readConfig(env).issuer;
  if (route === 'webhook') {
    const now = Date.now();
    // Well-formed but signed with no known secret: the gate needs the secret to refuse it.
    return new Request(`${issuer}${MANAGER_WEBHOOK_PATH}`, {
      method: 'POST',
      headers: { 'x-infisical-signature': `t=${now};${'0'.repeat(64)}` },
      body: JSON.stringify({ event: 'secrets.modified', timestamp: now }),
    });
  }
  if (route === 'identity') return new Request('http://probe.test/verify');
  return new Request(`${issuer}${MANAGER_JWKS_PATH}`);
}

/** The token's `iat` comes from the test so it can check the outcome exactly; it lives 10 minutes. */
async function buildIdentity(issuer: string, issuedAt: number): Promise<void> {
  const provider = await createProvider(FLY_ISSUER, issuer);
  const local = providerFetch([provider]);
  identity = {
    verifier: new IdentityVerifier({
      policies: loadPolicies({ 'fly-app.yaml': FLY_POLICY }).all(),
      environment: 'development',
      audience: issuer,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) =>
        await slowCall(calls.identity, () => local.fetch(input, init)),
    }),
    token: await signToken(
      provider,
      {
        org_id: '1111',
        org_name: 'acme',
        app_id: '2222',
        app_name: 'fly-app',
        machine_id: 'machine-1',
      },
      { issuedAt, expiresAt: issuedAt + 600 }
    ),
  };
}

async function verifyIdentity(): Promise<Response> {
  if (identity === null) return new Response('no verifier', { status: 500 });
  const outcome = await identity.verifier.verify(identity.token);
  return Response.json(outcome, { status: outcome.status === 'verified' ? 200 : 403 });
}

function isRoute(route: string | null): route is keyof typeof calls {
  return route === 'jwks' || route === 'webhook' || route === 'identity';
}

/**
 * The first request is cancelled while its signer, refresher or provider call is in flight; the
 * second arrives right after and must not depend on the first request's call.
 */
async function race(env: ProbeEnv, url: URL): Promise<Response> {
  const route = url.searchParams.get('route');
  if (!isRoute(route)) return new Response('unknown route', { status: 400 });
  if (route === 'identity') {
    await buildIdentity(readConfig(env).issuer, Number(url.searchParams.get('issuedAt')));
  }
  const first = await env.SELF.fetch(routeRequest(env, route), {
    signal: AbortSignal.timeout(100),
  }).then(
    response => response.status,
    () => 'cancelled'
  );
  const startedAt = Date.now();
  const second = await env.SELF.fetch(routeRequest(env, route), {
    signal: AbortSignal.timeout(3_000),
  }).then(
    async response => ({ status: response.status, body: await response.text() }),
    () => ({ status: 'timed_out', body: '' })
  );
  return Response.json({
    first,
    second: second.status,
    body: second.body,
    secondMs: Date.now() - startedAt,
    calls: calls[route],
  });
}

/** The kid of the service-token key set STS serves, fetched as a real request. */
async function servedKid(env: ProbeEnv): Promise<string | null> {
  const response = await env.SELF.fetch(`${readConfig(env).issuer}${JWKS_PATH}`);
  const jwks: { keys: Array<{ kid: string }> } = await response.json();
  return jwks.keys[0]?.kid ?? null;
}

/**
 * Two key-set requests and two mint calls at once, on a cold isolate and a cold token signer:
 * each must be answered by work of its own, never by a promise another request created.
 */
async function coldTokens(env: ProbeEnv): Promise<Response> {
  const issuer = readConfig(env).issuer;
  const request = { tokens: [{ audience: 'runtime-target', scope: 'runtime-target:probe.read' }] };
  const keySet = async () => {
    const response = await env.SELF.fetch(`${issuer}${JWKS_PATH}`);
    const jwks: { keys: Array<{ kid: string }> } = await response.json();
    return { status: response.status, kids: jwks.keys.map(key => key.kid) };
  };
  const mint = async () => {
    const result: MintResult = await env.MINTER.mintTokens(request);
    if (result.status !== 'ok') return { status: result.status, kids: [] };
    return {
      status: result.status,
      kids: result.tokens.map(token =>
        token.status === 'issued' ? String(decodeProtectedHeader(token.token).kid) : token.reason
      ),
    };
  };
  return Response.json(await Promise.all([keySet(), keySet(), mint(), mint()]));
}

const VERCEL_ISSUER = 'https://oidc.vercel.com/runtime-team';
let vercelMintProbe: {
  authority: MintAuthority;
  signerCalls: number;
  signerDelayMs: number;
} | null = null;

/** Only the provider and optional signer failure are stood in for; SELF uses the actual route. */
async function probeVercelMint(env: ProbeEnv, fault: string | null): Promise<Response> {
  const issuer = readConfig(env).issuer;
  const provider = await createProvider(VERCEL_ISSUER, issuer);
  const claims = {
    sub: 'owner:runtime-team:project:probe-web:environment:production',
    owner: 'runtime-team',
    owner_id: 'team_Runtime1',
    project: 'probe-web',
    project_id: 'prj_Runtime1',
    environment: 'production',
    act: { aud: 'https://vercel.com/runtime-team' },
  };
  const signer = fault === 'bad-signature' ? await createProvider(VERCEL_ISSUER, issuer) : provider;
  const token = await signToken(signer, claims, {
    issuer:
      fault === 'bad-issuer' ? 'https://oidc.vercel.com/runtime-team@bad.invalid' : VERCEL_ISSUER,
  });
  // Each probe gets its own policy index and thus a cold route verifier; paired mints share it.
  const state = {
    authority: {
      scopes: RUNTIME_SCOPES,
      policies: loadPolicies(
        {
          'probe-web.yaml': `
workload: probe-web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: runtime-team
  teamId: team_Runtime1
  projectId: prj_Runtime1
  projectName: probe-web
  environments: [production]
secrets: []
environmentGrants:
  production:
    scopes: ['runtime-target:probe.read']
`,
        },
        { scopeRegistry: RUNTIME_SCOPES }
      ),
    },
    signerCalls: 0,
    signerDelayMs: fault === 'signer-timeout' ? DELAYED_SIGNER_MS : 0,
  };
  const calls = { discovery: 0, jwks: 0, aborted: 0, other: 0 };
  const originalFetch = globalThis.fetch;
  vercelMintProbe = state;
  // No egress is possible through this probe: unexpected URLs are counted, never forwarded.
  globalThis.fetch = async (input, init) => {
    if (input === `${VERCEL_ISSUER}/.well-known/openid-configuration`) {
      calls.discovery += 1;
      if (fault === 'discovery-slow') await scheduler.wait(6_000);
      return new Response(null, { status: 503 });
    }
    if (input !== `${VERCEL_ISSUER}/.well-known/jwks` || init?.redirect !== 'manual') {
      calls.other += 1;
      return new Response(null, { status: 404 });
    }
    calls.jwks += 1;
    if (fault === 'jwks-503' && calls.jwks === 1) return new Response(null, { status: 503 });
    if (fault === 'jwks-network-terminal' || (fault === 'jwks-network' && calls.jwks === 1)) {
      throw new TypeError('fixture network failure');
    }
    if (fault === 'jwks-slow-headers' && calls.jwks === 1) {
      const held = Promise.withResolvers<Response>();
      init.signal?.addEventListener(
        'abort',
        () => {
          calls.aborted += 1;
          held.reject(new TypeError('fixture connection aborted'));
        },
        { once: true }
      );
      return await held.promise;
    }
    if (fault === 'jwks-timeout' || (fault === 'jwks-slow-body' && calls.jwks === 1)) {
      // Give fetch a 200 but leave its body pending until the attempt aborts it.
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener(
              'abort',
              () => {
                calls.aborted += 1;
                controller.error(new TypeError('fixture body aborted'));
              },
              { once: true }
            );
          },
        })
      );
    }
    return Response.json(provider.jwks);
  };
  try {
    const mint = async () => {
      const started = Date.now();
      const response = await env.SELF.fetch(`${issuer}/v1/token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          tokens: [{ audience: 'runtime-target', scope: 'runtime-target:probe.read' }],
        }),
      });
      const result: MintResult = await response.json();
      return {
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
        bodyRetryAfter: result.status === 'unavailable' ? result.retryAfterSeconds : null,
        result: result.status,
        issued: result.status === 'ok' && result.tokens[0]?.status === 'issued',
        elapsedMs: Date.now() - started,
        calls: { ...calls, signer: state.signerCalls },
      };
    };
    const first = await mint();
    return Response.json(fault === 'discovery-slow' ? [first, await mint()] : [first]);
  } finally {
    globalThis.fetch = originalFetch;
    vercelMintProbe = null;
  }
}

/** Local key material and no egress; the route, shipped policy, signer and audit are real. */
async function probeGcpMint(env: ProbeEnv, ctx: ExecutionContext): Promise<Response> {
  const config = readConfig(env);
  const provider = await createProvider('https://accounts.google.com', config.issuer);
  const otherKey = await createProvider(provider.issuer, config.issuer);
  const subject = '113771608034185910046';
  const claims = {
    sub: subject,
    azp: subject,
    email: 'kwf-drain@kilocode.iam.gserviceaccount.com',
    email_verified: true,
  };
  const requested = { audience: 'uts', scope: 'uts:bot-token.mint' };
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  let outage = true;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (url !== 'https://www.googleapis.com/oauth2/v3/certs' || init?.redirect !== 'manual') {
      return new Response(null, { status: 404 });
    }
    return outage ? new Response(null, { status: 503 }) : Response.json(provider.jwks);
  };
  const mint = async (source: typeof provider, ttl: number, expireDuringRead = false) => {
    const attestationExp = Math.floor(Date.now() / 1000) + ttl;
    const token = await signToken(source, claims, { expiresAt: attestationExp });
    const originalNow = Date.now;
    const json = JSON.stringify({ tokens: [requested] });
    let bodyRead = false;
    const body = expireDuringRead
      ? new ReadableStream(
          {
            pull(controller) {
              // Advance at the first read, after the route has verified the attestation.
              bodyRead = true;
              Date.now = () => attestationExp * 1000;
              controller.enqueue(new TextEncoder().encode(json));
              controller.close();
            },
          },
          { highWaterMark: 0 }
        )
      : json;
    const response = await handleRequest(
      new Request(`${config.issuer}/v1/token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body,
      }),
      env,
      ctx
    ).finally(() => {
      Date.now = originalNow;
    });
    const result: MintResult = await response.json();
    const entries =
      result.status === 'ok'
        ? result.tokens.map(entry => {
            if (entry.status !== 'issued') return entry;
            const { token, ...metadata } = entry;
            return { ...metadata, claims: decodeJwt(token) };
          })
        : [];
    return {
      attestationExp,
      bodyRead,
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      result: result.status,
      entries,
    };
  };
  try {
    const unavailable = await mint(provider, 120);
    outage = false;
    const issued = await mint(provider, 120);
    const expiring = await mint(provider, 59);
    const badSignature = await mint(otherKey, 120);
    const expiredDuringRead = await mint(provider, 120, true);
    const audit = (
      await Promise.all(
        Array.from({ length: TOKEN_SIGNER_SHARDS }, (_, shard) =>
          env.STS_TOKEN_SIGNER_DO.get(getTokenSignerId(env, config, shard)).issuedAudit()
        )
      )
    ).flat();
    return Response.json({
      unavailable,
      issued,
      expiring,
      badSignature,
      expiredDuringRead,
      urls,
      audit,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/** Calls the broker's former `mintAuthority()` method through the binding, as any caller could. */
async function authorityOverRpc(env: ProbeEnv): Promise<Response> {
  const binding = env.MINTER as unknown as { mintAuthority(): Promise<unknown> };
  try {
    await binding.mintAuthority();
    return Response.json({ reachable: true, error: null });
  } catch (error) {
    return Response.json({
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Both mint probes override isolate globals and restore them before another probe can start.
let mintProbeRunning = false;

export default {
  async fetch(request: Request, env: ProbeEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== 'probe.test') {
      return await handleRequest(request, env, ctx, vercelMintProbe?.authority);
    }
    switch (url.pathname) {
      case '/read':
        return await readBundle(env);
      case '/fill':
        return await readFilled(env, url.searchParams.get('deadlineMs'));
      case '/race':
        return await race(env, url);
      case '/verify':
        return await verifyIdentity();
      case '/strand':
        stranded = Promise.withResolvers<void>();
        void stranded.promise.then(() => {});
        return new Response('stranded');
      case '/settle':
        stranded?.resolve();
        return new Response('settled');
      case '/fills':
        return new Response(String(fillsBuilt));
      case '/token-kid':
        return Response.json({ kid: await servedKid(env) });
      case '/key-set-calls':
        return Response.json(keySetCalls);
      case '/cold-tokens':
        return await coldTokens(env);
      case '/vercel-mint':
      case '/gcp-mint':
        if (mintProbeRunning) return new Response('mint probe already running', { status: 409 });
        mintProbeRunning = true;
        try {
          return url.pathname === '/gcp-mint'
            ? await probeGcpMint(env, ctx)
            : await probeVercelMint(env, url.searchParams.get('fault'));
        } finally {
          mintProbeRunning = false;
        }
      case '/mint-authority':
        return await authorityOverRpc(env);
      default:
        return new Response('not found', { status: 404 });
    }
  },
} satisfies ExportedHandler<ProbeEnv>;
