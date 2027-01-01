import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey as JoseKey } from 'jose';
import {
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_USAGE_RECORD,
} from '@kilocode/sts-contracts';
import { ENKRYPT_USAGE_WRITE_PATH, EXA_USAGE_WRITE_PATH } from '@kilocode/usage-contracts';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type * as WebConstants from '@kilocode/web-shared/lib/constants';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { timingSafeEqual } from '@kilocode/encryption';
import type * as StsContracts from '@kilocode/sts-contracts';
import type * as SharedAuth from './internal-api-auth';
import type * as UsageRecordAuth from './usage-record-auth';
import { dispatchSecurityLifecyclePush } from '@kilocode/web-shared/lib/notifications-worker-client';
import { POST as recordUsage } from '@/app/api/internal/usage/record/route';
import { POST as recordEnkryptUsage } from '@/app/api/internal/enkrypt-usage/record/route';
import { POST as recordExaUsage } from '@/app/api/internal/exa-usage/record/route';
import { POST as securityNotification } from '@/app/api/internal/security-agent/notifications/route';
import { POST as instanceReady } from '@/app/api/internal/kiloclaw/instance-ready/route';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type * as ServerSecret from '@kilocode/web-shared/lib/server-secret';
import { POST as reviewStatus } from '@/app/api/internal/code-review-status/[reviewId]/route';
import { POST as botSessionCallback } from '@/app/api/internal/bot-session-callback/[botRequestId]/route';
import { POST as securityAnalysisCallback } from '@/app/api/internal/security-analysis-callback/[findingId]/route';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  bot_request_cloud_agent_sessions,
  bot_requests,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { GET as internalResourceMetadata } from '@/app/.well-known/oauth-protected-resource/api/internal/route';
import { GET as utsResourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import {
  authorizeInternalApiRequest,
  authorizeInternalServiceRequest,
  SECURITY_NOTIFICATIONS_SCOPES,
  verifyServiceToken,
  type InternalServiceEdge,
} from './internal-api-auth';

// The shared web receiver against a real verifier. Only the STS key-set fetch is stubbed. The
// registry carries the web scopes `igor/sts-c1-registry` registers, as it will once that lands;
// `usage-record-auth.test.ts` keeps the current registry and shows they are refused until then.

jest.mock('@kilocode/sts-contracts', () => {
  const actual = jest.requireActual<typeof StsContracts>('@kilocode/sts-contracts');
  return {
    ...actual,
    STS_SCOPE_REGISTRY: {
      ...actual.STS_SCOPE_REGISTRY,
      web: {
        scopes: [
          ...(actual.STS_SCOPE_REGISTRY.web?.scopes ?? []),
          'web:auto-routing.pool-pins.write',
          'web:auto-routing.production-profile.read',
          'web:usage.receipts.read',
          'web:usage.classifier.record',
          'web:usage.benchmark-grader.record',
          'web:usage.region-handoff.record',
          'web:byoc-credentials.read',
          'web:hosted-workspace-pull-requests.refresh',
          'web:glanceable-snapshot.read',
          'web:code-review.agent-callback',
          'web:code-review.status-callback',
          'web:compute-balance-alert.send',
          'web:scim.sync',
          'web:user-data-exports.ready',
          'web:security-notifications.lifecycle',
        ],
      },
    },
  };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  STS_URL: 'http://localhost:8825',
  SECURITY_AUTO_ANALYSIS_WORKER_URL: 'http://127.0.0.1:8797',
}));

jest.mock('@kilocode/web-shared/lib/constants', () => {
  const actual = jest.requireActual<typeof WebConstants>('@kilocode/web-shared/lib/constants');
  return {
    ...actual,
    get APP_URL() {
      return process.env.VERCEL_ENV === 'production' ? 'https://app.kilo.ai' : actual.APP_URL;
    },
  };
});

jest.mock('@kilocode/web-shared/lib/notifications-worker-client', () => ({
  dispatchSecurityFindingPush: jest.fn(),
  dispatchSecurityLifecyclePush: jest.fn(),
  dispatchLowBalancePush: jest.fn(),
}));

jest.mock('@/lib/bot', () => ({
  getBot: jest.fn(() => {
    throw new Error('Callback fixture must not call a bot platform');
  }),
}));
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: jest.fn(() => {
    throw new Error('Callback fixture must not call a bot platform');
  }),
}));
jest.mock('@/lib/bot/agent-runner', () => ({
  runBotAgent: jest.fn(() => {
    throw new Error('Callback fixture must not run a bot agent');
  }),
}));
const mockDeferredCallbacks: Promise<unknown>[] = [];
jest.mock('next/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/server'),
  after: (fn: () => unknown) => void mockDeferredCallbacks.push(Promise.resolve(fn())),
}));

jest.mock('@kilocode/web-shared/lib/server-secret', () => {
  const actual = jest.requireActual<typeof ServerSecret>('@kilocode/web-shared/lib/server-secret');
  return {
    ...actual,
    // Only the review-attempt proof uses this fixture; every other read stays real so the
    // shared-secret legacy checks keep working.
    readServerSecret: jest.fn((name: string, envValue?: string | (() => string)) =>
      name === 'CALLBACK_TOKEN_SECRET'
        ? Promise.resolve('review-callback-fixture')
        : actual.readServerSecret(name, envValue)
    ),
  };
});

jest.mock('@/lib/code-reviews/db/code-reviews', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/code-reviews/db/code-reviews'),
  getCodeReviewCallbackContext: jest.fn(async (reviewId: string, attemptId: string) => {
    if (
      reviewId !== '124d36d8-c080-4d60-bd6e-59be30b83748' ||
      attemptId !== '430a0336-9aae-4631-9db1-5ff952cdbc00'
    ) {
      return null;
    }
    const proofAttempt = { id: attemptId, code_review_id: reviewId };
    return { review: null, proofAttempt, latestAttempt: proofAttempt };
  }),
}));

const KID = 'internal-service-test';
const ORIGIN = new URL(APP_URL).origin;
// The STS resource `/api/internal`, never the origin document that describes the UTS `kilo-api`.
const CHALLENGE = `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/internal"`;
const JWKS_URLS = [LOCAL_STS_ISSUER, STS_ISSUERS.production].map(issuer => `${issuer}${JWKS_PATH}`);
const mockStsConfig = jest.requireMock<{ STS_URL: string }>(
  '@kilocode/web-shared/lib/config.server'
);
const SWITCHES = ['VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
const savedEnv = Object.fromEntries(SWITCHES.map(name => [name, process.env[name]]));
const nativeFetch = globalThis.fetch;

let signingKey: JoseKey;
let otherKey: JoseKey;
let jwks: { keys: unknown[] };
const keySetFetches: string[] = [];
let keySetUp = true;
let observed: jest.SpiedFunction<typeof console.log>;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair('EdDSA', { crv: 'Ed25519' })).privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'EdDSA' }] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!JWKS_URLS.includes(url)) return nativeFetch(input, init);
    keySetFetches.push(url);
    return keySetUp ? Response.json(jwks) : new Response(null, { status: 503 });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = nativeFetch;
  for (const name of SWITCHES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

beforeEach(() => {
  mockStsConfig.STS_URL = LOCAL_STS_ISSUER;
  for (const name of SWITCHES) delete process.env[name];
  delete process.env.INTERNAL_AUTH_OBSERVATION_ENABLED;
  resetInternalAuthObservation();
  observed = jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

type TokenOptions = {
  workload: string;
  scope: string;
  audience?: string;
  env?: string;
  issuer?: string;
  issuedAt?: number;
  key?: JoseKey;
};

async function token(options: TokenOptions): Promise<string> {
  const iat = options.issuedAt ?? Math.floor(Date.now() / 1000);
  return await new SignJWT({
    client_id: options.workload,
    req: options.workload,
    env: options.env ?? 'development',
    scope: options.scope,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: KID })
    .setIssuer(options.issuer ?? LOCAL_STS_ISSUER)
    .setSubject(`service:${options.workload}`)
    .setAudience(options.audience ?? 'web')
    .setJti(crypto.randomUUID())
    .setIssuedAt(iat)
    .setExpirationTime(iat + 300)
    .sign(options.key ?? signingKey);
}

async function bearer(options: TokenOptions): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await token(options)}` };
}

const SCIM = { workload: 'cloudflare-scim-sync', scope: 'web:scim.sync' };
const internalApiSecret = getEnvVariable('INTERNAL_API_SECRET');

const secret = { 'x-internal-api-key': internalApiSecret };

/** Runs the shared receiver with the standard secret check as the legacy check, counting calls. */
async function authorize(
  edge: InternalServiceEdge,
  headers: Record<string, string>,
  route = 'test_route'
) {
  const request = new Request(`${ORIGIN}/api/internal/test`, { method: 'POST', headers });
  let legacyCalls = 0;
  const result = await authorizeInternalServiceRequest(request, edge, route, () => {
    legacyCalls += 1;
    return authorizeInternalApiRequest(request, route);
  });
  return { result, legacyCalls };
}

async function expectRefused(
  outcome: { result: unknown; legacyCalls: number },
  status: number,
  body?: Record<string, unknown>
) {
  expect(outcome.result).toBeInstanceOf(Response);
  const response = outcome.result as Response;
  expect(response.status).toBe(status);
  if (body !== undefined) expect((await response.json()) as unknown).toMatchObject(body);
  return response;
}

function observations(): Record<string, unknown>[] {
  return observed.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>);
}

describe('strict internal service edges', () => {
  beforeEach(() => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockStsConfig.STS_URL = STS_ISSUERS.production;
  });

  const cases = [
    ['byoc_credentials_read', 'web:byoc-credentials.read', 'cloud-agent-next', 'cloud-agent-next'],
    [
      'hosted_workspace_refresh',
      'web:hosted-workspace-pull-requests.refresh',
      'cloud-agent-next',
      'cloud-agent-next',
    ],
    [
      'auto_routing_pool_pins',
      'web:auto-routing.pool-pins.write',
      'auto-routing-benchmark',
      'auto-routing-benchmark',
    ],
    [
      'usage_receipts',
      'web:usage.receipts.read',
      'auto-routing-benchmark',
      'auto-routing-benchmark',
    ],
    [
      'auto_routing_production_profile',
      'web:auto-routing.production-profile.read',
      'auto-routing-benchmark',
      'auto-routing-benchmark',
    ],
    [
      'compute_balance_alert',
      'web:compute-balance-alert.send',
      'container-usage-meter',
      'container-usage-meter',
    ],
    ['glanceable_snapshot', 'web:glanceable-snapshot.read', 'notifications', 'notifications'],
    [
      'security_notifications',
      'web:security-notifications.dispatch',
      'cloudflare-security-sync',
      'security-sync',
    ],
    [
      'security_notifications',
      'web:security-notifications.lifecycle',
      'security-auto-analysis',
      'security-auto-analysis',
    ],
    [
      'user_data_exports_ready',
      'web:user-data-exports.ready',
      'user-data-export',
      'user-data-export',
    ],
    ['scim_sync', 'web:scim.sync', 'cloudflare-scim-sync', 'scim-sync'],
    ['models_health', 'web:models-health.read', 'models-health-check', 'models-health-check'],
  ] as const satisfies readonly (readonly [InternalServiceEdge, string, string, string])[];

  it.each(cases)('%s requires a scoped STS token for %s', async (edge, scope, workload, caller) => {
    const legacy: Record<string, string> =
      edge === 'auto_routing_production_profile'
        ? { authorization: ['Bearer', 'retired-profile-fixture'].join(' ') }
        : edge === 'glanceable_snapshot'
          ? { 'x-internal-secret': internalApiSecret }
          : edge === 'models_health'
            ? { authorization: `Bearer ${internalApiSecret}` }
            : secret;
    const refused = await authorize(edge, legacy);
    const response = await expectRefused(refused, 401);
    expect(response.headers.get('www-authenticate')).toContain(
      `${APP_URL}/.well-known/oauth-protected-resource/api/internal`
    );
    expect(refused.legacyCalls).toBe(0);

    const claims = { scope, env: 'production', issuer: STS_ISSUERS.production };
    const headers = await bearer({ workload, ...claims });
    const wrongWorkload = await authorize(edge, await bearer({ workload: 'web', ...claims }));
    await expectRefused(wrongWorkload, 403, { error: 'insufficient_scope' });
    expect(wrongWorkload.legacyCalls).toBe(0);
    const mixed = await authorize(edge, { ...headers, ...secret });
    await expectRefused(mixed, 400, { error: 'invalid_request' });
    expect(mixed.legacyCalls).toBe(0);
    expect(observations()).toEqual([]);

    expect(await authorize(edge, headers, edge)).toEqual({
      result: { credential: 'sts', scope },
      legacyCalls: 0,
    });
    expect(observations()).toEqual([expect.objectContaining({ route: edge, auth: 'sts', caller })]);
  });
});

describe('development and preview receiver compatibility', () => {
  it('keeps SCIM on the legacy credential in Vercel previews', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    expect(await authorize('scim_sync', secret)).toEqual({
      result: { credential: 'legacy' },
      legacyCalls: 1,
    });
  });
});

describe('production callback admission', () => {
  const EDGES = [
    ['bot_session_callback', 'x-bot-callback-token', 'web:bot-session.callback'],
    ['security_analysis_callback', 'x-callback-token', 'web:security-analysis.callback'],
    ['code_review_status', 'x-callback-token', 'web:code-review.agent-callback'],
  ] as const;

  it.each(EDGES)('%s requires STS in production', async (edge, legacyHeader, scope) => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockStsConfig.STS_URL = STS_ISSUERS.production;
    const refused = await authorize(edge, { [legacyHeader]: 'legacy-fixture' });
    await expectRefused(refused, 401);
    expect(refused.legacyCalls).toBe(0);

    const headers = await bearer({
      workload: 'cloud-agent-next',
      scope,
      env: 'production',
      issuer: STS_ISSUERS.production,
    });
    expect(await authorize(edge, headers)).toEqual({
      result: { credential: 'sts', scope },
      legacyCalls: 0,
    });
  });
});

describe('code review callbacks', () => {
  it.each([
    [
      'kilo-code-review-worker',
      'web:code-review.status-callback',
      'web:code-review.agent-callback',
    ],
    ['cloud-agent-next', 'web:code-review.agent-callback', 'web:code-review.status-callback'],
  ])('requires the exact callback scope for %s', async (workload, scope, foreignScope) => {
    const admitted = await authorize('code_review_status', await bearer({ workload, scope }));
    expect(admitted.result).toEqual({ credential: 'sts', scope });
    expect(admitted.legacyCalls).toBe(0);
    const refused = await authorize(
      'code_review_status',
      await bearer({ workload, scope: foreignScope })
    );
    await expectRefused(refused, 403);
    expect(refused.legacyCalls).toBe(0);
  });

  it('refuses a legacy queued callback before opening its body even with the old dual setting', async () => {
    process.env.CODE_REVIEW_STATUS_RECEIVER_AUTH = 'dual';
    const reviewId = '124d36d8-c080-4d60-bd6e-59be30b83748';
    const attemptId = '430a0336-9aae-4631-9db1-5ff952cdbc00';
    const token = await deriveCallbackToken({
      secret: 'review-callback-fixture',
      scope: 'code-review-status-callback',
      resourceParts: [reviewId, attemptId],
    });
    const req = new NextRequest(
      `${ORIGIN}/api/internal/code-review-status/${reviewId}?attemptId=${attemptId}`,
      { method: 'POST', headers: { 'X-Callback-Token': token }, body: '{}' }
    );
    jest.mocked(readServerSecret).mockClear();
    const response = await reviewStatus(req, { params: Promise.resolve({ reviewId }) });
    expect(response.status).toBe(401);
    expect(req.bodyUsed).toBe(false);
    expect(readServerSecret).not.toHaveBeenCalled();
  });

  it('refuses a legacy callback with the STS challenge without reading the callback secret', async () => {
    const readSecret = jest.mocked(readServerSecret);
    const previousReadSecret = readSecret.getMockImplementation();
    const previousReceiverAuth = process.env.CODE_REVIEW_STATUS_RECEIVER_AUTH;
    try {
      process.env.CODE_REVIEW_STATUS_RECEIVER_AUTH = 'dual';
      readSecret.mockImplementation(() => Promise.reject(new Error('offline')));
      readSecret.mockClear();
      const reviewId = '124d36d8-c080-4d60-bd6e-59be30b83748';
      const attemptId = '430a0336-9aae-4631-9db1-5ff952cdbc00';
      const token = await deriveCallbackToken({
        secret: 'review-callback-fixture',
        scope: 'code-review-status-callback',
        resourceParts: [reviewId, attemptId],
      });
      const req = new NextRequest(
        `${ORIGIN}/api/internal/code-review-status/${reviewId}?attemptId=${attemptId}`,
        { method: 'POST', headers: { 'X-Callback-Token': token }, body: '{}' }
      );
      const response = await reviewStatus(req, { params: Promise.resolve({ reviewId }) });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
      expect(response.headers.get('www-authenticate')).toContain(CHALLENGE);
      expect(req.bodyUsed).toBe(false);
      expect(readSecret).not.toHaveBeenCalled();
    } finally {
      if (previousReadSecret) readSecret.mockImplementation(previousReadSecret);
      else readSecret.mockReset();
      if (previousReceiverAuth === undefined) {
        delete process.env.CODE_REVIEW_STATUS_RECEIVER_AUTH;
      } else {
        process.env.CODE_REVIEW_STATUS_RECEIVER_AUTH = previousReceiverAuth;
      }
    }
  });

  it('admits a scoped callback body only for its persisted review attempt', async () => {
    const headers = await bearer({
      workload: 'kilo-code-review-worker',
      scope: 'web:code-review.status-callback',
    });
    const attempt = '430a0336-9aae-4631-9db1-5ff952cdbc00';
    const review = '124d36d8-c080-4d60-bd6e-59be30b83748';
    const proof = await deriveCallbackToken({
      secret: 'review-callback-fixture',
      scope: 'code-review-attempt-proof',
      resourceParts: [review, attempt],
    });
    for (const [reviewId, attemptId, attemptProof, status] of [
      [review, undefined, proof, 401],
      [review, attempt, undefined, 401],
      [review, attempt, 'a'.repeat(64), 401],
      ['e29acaa5-869c-4482-b883-1fb27d315645', attempt, proof, 401],
      [review, attempt, proof, 503],
      [review, attempt, proof, 400],
    ] as const) {
      const url = new URL(`/api/internal/code-review-status/${reviewId}`, ORIGIN);
      if (attemptId !== undefined) url.searchParams.set('attemptId', attemptId);
      const callbackHeaders = new Headers(headers);
      if (attemptProof) callbackHeaders.set('X-Code-Review-Attempt-Proof', attemptProof);
      if (status === 503) jest.mocked(readServerSecret).mockRejectedValueOnce(new Error('offline'));
      const req = new NextRequest(url, { method: 'POST', headers: callbackHeaders, body: '{}' });
      const response = await reviewStatus(req, { params: Promise.resolve({ reviewId }) });
      expect(response.status).toBe(status);
      expect(req.bodyUsed).toBe(status === 400);
    }
  });
});

describe('scoped bot and security-analysis callback routes', () => {
  const workload = 'cloud-agent-next';
  const botScope = 'web:bot-session.callback';
  const securityScope = 'web:security-analysis.callback';
  const session = 'fixture-cloud-session';
  const kiloSession = 'fixture-kilo-session';

  function credential(scope: string, ...resourceParts: string[]) {
    return deriveCallbackToken({ secret: 'review-callback-fixture', scope, resourceParts });
  }

  it.each(['legacy', 'sts'])('settles a registered bot request with %s', async mode => {
    const user = await insertTestUser();
    const botRequestId = crypto.randomUUID();
    await db.insert(bot_requests).values({
      id: botRequestId,
      created_by: user.id,
      platform: 'slack',
      platform_thread_id: 'fixture-thread',
      platform_message_id: 'fixture-message',
      user_message: 'Fixture',
      status: 'pending',
    });
    await db.insert(bot_request_cloud_agent_sessions).values({
      bot_request_id: botRequestId,
      spawn_group_id: crypto.randomUUID(),
      cloud_agent_session_id: `${session}-${botRequestId}`,
      kilo_session_id: kiloSession,
      callback_step: 2,
    });
    const registeredSession = `${session}-${botRequestId}`;
    const legacy = {
      'x-bot-callback-token': await credential('bot-session-callback', botRequestId),
    };
    const scoped = {
      ...(await bearer({ workload, scope: botScope })),
      'x-bot-callback-proof': await credential('bot-session-callback-proof', botRequestId, '2'),
    };
    async function deliver(
      headers: Record<string, string>,
      cloudAgentSessionId = registeredSession
    ) {
      const request = new NextRequest(
        `${ORIGIN}/api/internal/bot-session-callback/${botRequestId}?currentStep=2`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            status: 'failed',
            cloudAgentSessionId,
            kiloSessionId: kiloSession,
          }),
        }
      );
      const response = await botSessionCallback(request, {
        params: Promise.resolve({ botRequestId }),
      });
      for (const callback of mockDeferredCallbacks.splice(0)) await callback;
      return response.status;
    }

    expect(await deliver({ ...legacy, ...scoped })).toBe(400);
    if (mode === 'sts') {
      expect(
        await deliver({ ...scoped, ...(await bearer({ workload, scope: securityScope })) })
      ).toBe(403);
      expect(
        await deliver({
          ...scoped,
          ...(await bearer({ workload: 'user-data-export', scope: botScope })),
        })
      ).toBe(403);
      expect(await deliver({ ...scoped, authorization: 'Bearer invalid' })).toBe(401);
      expect(
        await deliver({
          ...scoped,
          'x-bot-callback-proof': await credential(
            'bot-session-callback-proof',
            crypto.randomUUID(),
            '2'
          ),
        })
      ).toBe(401);
      expect(await deliver(scoped, 'unregistered-session')).toBe(503);
    }
    const readChild = async () => {
      const [row] = await db
        .select()
        .from(bot_request_cloud_agent_sessions)
        .where(eq(bot_request_cloud_agent_sessions.cloud_agent_session_id, registeredSession));
      return row;
    };
    expect(await readChild()).toMatchObject({ status: 'running', terminal_at: null });
    const valid = mode === 'sts' ? scoped : legacy;
    expect(await deliver(valid)).toBe(200);
    const settled = await readChild();
    expect(settled).toMatchObject({ status: 'failed', terminal_at: expect.any(String) });
    expect(await deliver(valid)).toBe(200);
    expect(await readChild()).toEqual(settled);
  });

  it.each(['legacy', 'sts'])(
    'admits only a bound security-analysis callback with %s',
    async mode => {
      const user = await insertTestUser();
      const findingId = crypto.randomUUID();
      const attempt = `manual-restart:${crypto.randomUUID()}`;
      await db.insert(security_findings).values({
        id: findingId,
        owned_by_user_id: user.id,
        repo_full_name: 'fixture/repo',
        source: 'dependabot',
        source_id: findingId,
        severity: 'high',
        package_name: 'fixture',
        package_ecosystem: 'npm',
        title: 'Fixture',
        analysis_status: 'running',
        session_id: session,
        cli_session_id: kiloSession,
      });
      await db.insert(security_analysis_queue).values({
        finding_id: findingId,
        owned_by_user_id: user.id,
        queue_status: 'running',
        severity_rank: 1,
        queued_at: new Date().toISOString(),
        claim_token: attempt,
      });
      const legacyToken = await credential('security-analysis-callback', findingId, attempt);
      const legacy = { 'x-callback-token': legacyToken };
      const scoped = {
        ...(await bearer({ workload, scope: securityScope })),
        'x-security-analysis-attempt-proof': await credential(
          'security-analysis-attempt-proof',
          findingId,
          attempt
        ),
      };
      const originalFetch = globalThis.fetch;
      const forwarded = jest.fn(async (_input: string, _init?: RequestInit) =>
        Response.json({ accepted: true }, { status: 202 })
      );
      const workerUrl = `http://127.0.0.1:8797/internal/security-analysis-callback/${findingId}?attempt=${encodeURIComponent(attempt)}`;
      globalThis.fetch = (input, init) =>
        String(input) === workerUrl ? forwarded(workerUrl, init) : originalFetch(input, init);
      async function deliver(
        headers: Record<string, string>,
        cloudAgentSessionId = session,
        attemptToken = attempt
      ) {
        const request = new NextRequest(
          `${ORIGIN}/api/internal/security-analysis-callback/${findingId}?attempt=${encodeURIComponent(attemptToken)}`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              status: 'failed',
              sessionId: session,
              cloudAgentSessionId,
              kiloSessionId: kiloSession,
              executionId: 'fixture-execution',
            }),
          }
        );
        return (await securityAnalysisCallback(request, { params: Promise.resolve({ findingId }) }))
          .status;
      }
      try {
        expect(await deliver({ ...legacy, ...scoped })).toBe(400);
        if (mode === 'sts') {
          expect(
            await deliver({ ...scoped, ...(await bearer({ workload, scope: botScope })) })
          ).toBe(403);
          expect(
            await deliver({
              ...scoped,
              ...(await bearer({ workload: 'user-data-export', scope: securityScope })),
            })
          ).toBe(403);
          expect(await deliver(scoped, 'wrong-session')).toBe(401);
          expect(await deliver(scoped, session, 'wrong-attempt')).toBe(401);
          expect(
            await deliver(
              {
                ...scoped,
                'x-security-analysis-attempt-proof': await credential(
                  'security-analysis-attempt-proof',
                  findingId,
                  'superseded'
                ),
              },
              session,
              'superseded'
            )
          ).toBe(401);
          expect(
            await deliver({ ...scoped, 'x-security-analysis-attempt-proof': legacyToken })
          ).toBe(401);
        }
        expect(forwarded).not.toHaveBeenCalled();
        expect(await deliver(mode === 'sts' ? scoped : legacy)).toBe(202);
        expect(forwarded).toHaveBeenCalledTimes(1);
        expect(new Headers(forwarded.mock.calls[0]?.[1]?.headers).get('x-callback-token')).toBe(
          legacyToken
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  );
});

describe('strict SCIM verification', () => {
  it.each([
    ['another workload', { ...SCIM, workload: 'user-data-export' }, 403, 'insufficient_scope'],
    [
      'another web scope',
      { ...SCIM, scope: 'web:user-data-exports.ready' },
      403,
      'insufficient_scope',
    ],
    ['an unregistered scope', { ...SCIM, scope: 'web:not-registered' }, 403, 'insufficient_scope'],
    [
      'another audience',
      { ...SCIM, audience: 'o11y', scope: 'o11y:alerting.read' },
      403,
      'insufficient_scope',
    ],
    ['another environment', { ...SCIM, env: 'production' }, 401, 'invalid_token'],
    ['another issuer', { ...SCIM, issuer: STS_ISSUERS.production }, 401, 'invalid_token'],
    [
      'an expired token',
      { ...SCIM, issuedAt: Math.floor(Date.now() / 1000) - 1_000 },
      401,
      'invalid_token',
    ],
  ])('refuses %s with no fallback to the secret', async (_name, options, status, error) => {
    const outcome = await authorize('scim_sync', await bearer(options));
    const response = await expectRefused(outcome, status, { error });
    expect(response.headers.get('www-authenticate')).toContain(CHALLENGE);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(outcome.legacyCalls).toBe(0);
    expect(observations()).toEqual([]);
  });

  it('refuses a forged or malformed bearer with 401 and no fallback', async () => {
    const forged = await authorize('scim_sync', await bearer({ ...SCIM, key: otherKey }));
    await expectRefused(forged, 401, { error: 'invalid_token' });
    const malformed = await authorize('scim_sync', { authorization: 'Bearer not-a-token' });
    await expectRefused(malformed, 401);
    expect(forged.legacyCalls + malformed.legacyCalls).toBe(0);
  });

  it.each([
    ['x-internal-api-key'],
    ['x-internal-secret'],
    ['x-callback-token'],
    ['x-bot-callback-token'],
  ])('refuses an STS bearer beside %s with 400, valid or not', async header => {
    for (const authorization of [await bearer(SCIM), { authorization: 'Bearer not-a-token' }]) {
      const outcome = await authorize('scim_sync', {
        ...authorization,
        [header]: internalApiSecret,
      });
      await expectRefused(outcome, 400, { error: 'invalid_request' });
      expect(outcome.legacyCalls).toBe(0);
    }
  });

  it.each([
    ['the correct secret', secret],
    ['x-internal-secret', { 'x-internal-secret': internalApiSecret }],
    ['no credential', {}],
  ])(
    'refuses %s with the production challenge without running the legacy check',
    async (_n, headers) => {
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_TARGET_ENV = 'production';
      mockStsConfig.STS_URL = STS_ISSUERS.production;
      const outcome = await authorize('scim_sync', headers);
      const response = await expectRefused(outcome, 401, { error: 'Unauthorized' });
      expect(response.headers.get('www-authenticate')).toBe(
        'Bearer resource_metadata="https://app.kilo.ai/.well-known/oauth-protected-resource/api/internal"'
      );
      expect(outcome.legacyCalls).toBe(0);
    }
  );

  it('without an STS deployment refuses everything with 503', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    for (const headers of [await bearer(SCIM), secret, {}]) {
      const outcome = await authorize('scim_sync', headers);
      await expectRefused(outcome, 503);
      expect(outcome.legacyCalls).toBe(0);
    }
  });
});

describe('the legacy secret as a bearer (production profile)', () => {
  const PROFILE = {
    workload: 'auto-routing-benchmark',
    scope: 'web:auto-routing.production-profile.read',
  };

  /**
   * A legacy check shaped like one an edge that still keeps it runs: the bearer compared with the
   * configured secret. The production-profile edge has no legacy arm, so this fixture stands in
   * for the check an older client of the edge would have reached.
   */
  async function profile(headers: Record<string, string>, secret: string | Error) {
    const request = new Request(
      `${ORIGIN}/api/internal/auto-routing-benchmark/production-profile`,
      {
        headers,
      }
    );
    let legacyCalls = 0;
    const result = await authorizeInternalServiceRequest(
      request,
      'auto_routing_production_profile',
      'auto_routing_benchmark_production_profile',
      async () => {
        legacyCalls += 1;
        if (secret instanceof Error) throw secret;
        const presented = extractBearerToken(request.headers.get('authorization'));
        return presented !== null && timingSafeEqual(presented, secret)
          ? null
          : Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
    );
    return { result, legacyCalls };
  }

  let jwsSecret: string;

  beforeEach(async () => {
    // A configured secret that is itself a compact JWS, even a signed one: only an exact match may
    // make it legacy, never its shape.
    jwsSecret = await token({ ...PROFILE, key: otherKey });
  });

  it('never reads the legacy secret: a valid token passes even when the read would fail', async () => {
    const outcome = await profile(await bearer(PROFILE), new Error('secret unavailable'));
    expect(outcome.result).toEqual({ credential: 'sts', scope: PROFILE.scope });
    expect(outcome.legacyCalls).toBe(0);
  });

  it('refuses an exact legacy match even when the secret looks like a signed JWT', async () => {
    const outcome = await profile({ authorization: `Bearer ${jwsSecret}` }, jwsSecret);
    const response = await expectRefused(outcome, 401, { error: 'invalid_token' });
    expect(response.headers.get('www-authenticate')).toContain(CHALLENGE);
    expect(outcome.legacyCalls).toBe(0);
  });
});

describe('per-edge scopes and workloads', () => {
  it('restricts production model health to the dedicated workload without reading the old key', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockStsConfig.STS_URL = STS_ISSUERS.production;
    const probe = {
      workload: 'models-health-check',
      scope: 'web:models-health.read',
      env: 'production',
      issuer: STS_ISSUERS.production,
    };
    expect(await authorize('models_health', await bearer(probe))).toEqual({
      result: { credential: 'sts', scope: probe.scope },
      legacyCalls: 0,
    });
    await expectRefused(
      await authorize('models_health', await bearer({ ...probe, workload: 'web' })),
      403
    );
    const legacy = await authorize('models_health', { authorization: 'Bearer old-probe' });
    await expectRefused(legacy, 401);
    expect(legacy.legacyCalls).toBe(0);
  });
});

describe('scope-hinted grant selection', () => {
  const DEPLOYMENT = {
    environment: 'development',
    issuer: LOCAL_STS_ISSUER,
    origin: ORIGIN,
  } as const;
  const METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/api/internal`;
  const GRANTS = [
    { scope: 'web:scim.sync', workload: 'cloudflare-scim-sync', caller: 'scim-sync' },
    { scope: 'web:glanceable-snapshot.read', workload: 'notifications', caller: 'notifications' },
  ] as const;
  const call = async (scope: string, workload: string) =>
    new Request(`${ORIGIN}/api/internal/test`, {
      method: 'POST',
      headers: await bearer({ scope, workload }),
    });

  it('verifies the grant the bearer names when it is not the first', async () => {
    await expect(
      verifyServiceToken(
        await call('web:glanceable-snapshot.read', 'notifications'),
        DEPLOYMENT,
        GRANTS,
        METADATA
      )
    ).resolves.toMatchObject({
      ok: true,
      grant: { scope: 'web:glanceable-snapshot.read', workload: 'notifications' },
    });
  });

  it('keeps the first grant refusal for a bearer naming another scope', async () => {
    const outcome = await verifyServiceToken(
      await call('web:usage.receipts.read', 'cloudflare-scim-sync'),
      DEPLOYMENT,
      GRANTS,
      METADATA
    );
    expect(outcome).toMatchObject({
      ok: false,
      status: 403,
      error: 'insufficient_scope',
      reason: 'scope_mismatch',
    });
    if (outcome.ok) throw new Error('expected a refusal');
    expect(await outcome.response.json()).toEqual({
      error: 'insufficient_scope',
      scope: 'web:scim.sync',
    });
  });
});

describe('an unreachable STS key set', () => {
  it('answers STS tokens 503 with Retry-After and never runs the legacy check', async () => {
    keySetUp = false;
    try {
      let load: typeof authorizeInternalServiceRequest | undefined;
      // A fresh module instance: its verifier holds no key set yet.
      await jest.isolateModulesAsync(async () => {
        load = (await import('./internal-api-auth')).authorizeInternalServiceRequest;
      });
      if (load === undefined) throw new Error('module did not load');
      const request = new Request(`${ORIGIN}/api/internal/test`, {
        method: 'POST',
        headers: await bearer(SCIM),
      });
      let legacyCalls = 0;
      const refused = await load(request, 'scim_sync', 'scim_user', async () => {
        legacyCalls += 1;
        return null;
      });
      expect(refused).toBeInstanceOf(Response);
      const response = refused as Response;
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).not.toBeNull();
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
      expect(legacyCalls).toBe(0);
    } finally {
      keySetUp = true;
    }
  });
});

describe('production KiloClaw billing side effects admission', () => {
  const grant = {
    workload: 'kiloclaw-billing',
    scope: 'web:kiloclaw.billing-side-effects.write',
    env: 'production',
    issuer: STS_ISSUERS.production,
  };

  beforeEach(() => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockStsConfig.STS_URL = STS_ISSUERS.production;
  });

  it('admits a scoped STS token from kiloclaw-billing without the legacy check', async () => {
    const outcome = await authorize(
      'kiloclaw_billing_side_effects',
      await bearer(grant),
      'kiloclaw_billing_side_effects'
    );
    expect(outcome).toEqual({
      result: { credential: 'sts', scope: grant.scope },
      legacyCalls: 0,
    });
    expect(observations()).toEqual([
      expect.objectContaining({
        route: 'kiloclaw_billing_side_effects',
        auth: 'sts',
        caller: 'kiloclaw-billing',
      }),
    ]);
  });

  it('refuses the legacy shared secret without checking it', async () => {
    const outcome = await authorize('kiloclaw_billing_side_effects', secret);
    await expectRefused(outcome, 401);
    expect(outcome.legacyCalls).toBe(0);
  });

  it('refuses a scoped token from the wrong workload with 403', async () => {
    const outcome = await authorize(
      'kiloclaw_billing_side_effects',
      await bearer({ ...grant, workload: 'cloudflare-gmail-push' })
    );
    await expectRefused(outcome, 403, { error: 'insufficient_scope' });
    expect(outcome.legacyCalls).toBe(0);
  });

  it('refuses a request with neither credential with 401', async () => {
    const outcome = await authorize('kiloclaw_billing_side_effects', {});
    await expectRefused(outcome, 401);
  });

  it('answers 503 while the STS key set is unavailable and never runs the legacy check', async () => {
    keySetUp = false;
    try {
      let load: typeof authorizeInternalServiceRequest | undefined;
      await jest.isolateModulesAsync(async () => {
        load = (await import('./internal-api-auth')).authorizeInternalServiceRequest;
      });
      if (load === undefined) throw new Error('module did not load');
      const request = new Request(`${ORIGIN}/api/internal/kiloclaw/billing-side-effects`, {
        method: 'POST',
        headers: await bearer(grant),
      });
      let legacyCalls = 0;
      const refused = await load(
        request,
        'kiloclaw_billing_side_effects',
        'kiloclaw_billing_side_effects',
        async () => {
          legacyCalls += 1;
          return null;
        }
      );
      expect(refused).toBeInstanceOf(Response);
      expect((refused as Response).status).toBe(503);
      expect(legacyCalls).toBe(0);
    } finally {
      keySetUp = true;
    }
  });
});

describe('production KiloClaw web route admission', () => {
  const edges = [
    {
      edge: 'kiloclaw_instance_ready',
      scope: 'web:kiloclaw.instance-ready.write',
      otherScope: 'web:kiloclaw.scheduled-actions.write',
    },
    {
      edge: 'kiloclaw_scheduled_action_side_effects',
      scope: 'web:kiloclaw.scheduled-actions.write',
      otherScope: 'web:kiloclaw.instance-ready.write',
    },
  ] as const;

  beforeEach(() => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockStsConfig.STS_URL = STS_ISSUERS.production;
  });

  it('lets only the scoped STS token reach instance-ready body validation', async () => {
    const target = `${ORIGIN}/api/internal/kiloclaw/instance-ready`;
    const request = (headers: Record<string, string>) =>
      new NextRequest(target, { method: 'POST', headers, body: '{}' });

    expect((await instanceReady(request(secret))).status).toBe(401);

    const headers = await bearer({
      workload: 'kiloclaw',
      scope: 'web:kiloclaw.instance-ready.write',
      env: 'production',
      issuer: STS_ISSUERS.production,
    });
    const admitted = await instanceReady(request(headers));
    expect(admitted.status).toBe(400);
    await expect(admitted.json()).resolves.toEqual({ error: 'Invalid body' });
  });

  for (const { edge, scope, otherScope } of edges) {
    const grant = {
      workload: 'kiloclaw',
      scope,
      env: 'production',
      issuer: STS_ISSUERS.production,
    };

    it(`${edge}: admits a scoped STS token from kiloclaw without the legacy check`, async () => {
      const outcome = await authorize(edge, await bearer(grant), edge);
      expect(outcome).toEqual({
        result: { credential: 'sts', scope },
        legacyCalls: 0,
      });
      expect(observations()).toEqual([
        expect.objectContaining({ route: edge, auth: 'sts', caller: 'kiloclaw' }),
      ]);
    });

    it(`${edge}: refuses the legacy shared secret without checking it`, async () => {
      const outcome = await authorize(edge, secret);
      await expectRefused(outcome, 401);
      expect(outcome.legacyCalls).toBe(0);
    });

    it(`${edge}: refuses a scoped token from the wrong workload with 403`, async () => {
      const outcome = await authorize(
        edge,
        await bearer({ ...grant, workload: 'kiloclaw-billing' }),
        edge
      );
      await expectRefused(outcome, 403, { error: 'insufficient_scope' });
      expect(outcome.legacyCalls).toBe(0);
    });

    it(`${edge}: refuses a kiloclaw token with the sibling route scope with 403`, async () => {
      const outcome = await authorize(edge, await bearer({ ...grant, scope: otherScope }), edge);
      await expectRefused(outcome, 403, { error: 'insufficient_scope' });
      expect(outcome.legacyCalls).toBe(0);
    });

    it(`${edge}: refuses a request with neither credential with 401`, async () => {
      const outcome = await authorize(edge, {}, edge);
      await expectRefused(outcome, 401);
    });

    it(`${edge}: refuses a forged bearer with 401 and no legacy fallback`, async () => {
      const outcome = await authorize(edge, await bearer({ ...grant, key: otherKey }), edge);
      await expectRefused(outcome, 401, { error: 'invalid_token' });
      expect(outcome.legacyCalls).toBe(0);
    });

    it(`${edge}: refuses mixed STS and legacy credentials with 400`, async () => {
      const outcome = await authorize(edge, { ...(await bearer(grant)), ...secret }, edge);
      await expectRefused(outcome, 400, { error: 'invalid_request' });
      expect(outcome.legacyCalls).toBe(0);
    });

    it(`${edge}: answers 503 while the STS key set is unavailable and never runs the legacy check`, async () => {
      keySetUp = false;
      try {
        let load: typeof authorizeInternalServiceRequest | undefined;
        await jest.isolateModulesAsync(async () => {
          load = (await import('./internal-api-auth')).authorizeInternalServiceRequest;
        });
        if (load === undefined) throw new Error('module did not load');
        const request = new Request(`${ORIGIN}/api/internal/kiloclaw/test`, {
          method: 'POST',
          headers: await bearer(grant),
        });
        let legacyCalls = 0;
        const refused = await load(request, edge, edge, async () => {
          legacyCalls += 1;
          return null;
        });
        expect(refused).toBeInstanceOf(Response);
        expect((refused as Response).status).toBe(503);
        expect(legacyCalls).toBe(0);
      } finally {
        keySetUp = true;
      }
    });
  }
});

describe('one verifier for every edge', () => {
  it('fetches the STS key set once across edges and the usage record routes', async () => {
    let shared: typeof SharedAuth | undefined;
    let usage: typeof UsageRecordAuth | undefined;
    await jest.isolateModulesAsync(async () => {
      shared = await import('./internal-api-auth');
      usage = await import('./usage-record-auth');
    });
    if (shared === undefined || usage === undefined) throw new Error('modules did not load');
    const before = keySetFetches.length;
    const request = async (options: TokenOptions, extra: Record<string, string> = {}) =>
      new Request(`${ORIGIN}/api/internal/test`, {
        method: 'POST',
        headers: { ...(await bearer(options)), ...extra },
      });
    const results = await Promise.all([
      shared.authorizeInternalServiceRequest(
        await request(SCIM),
        'scim_sync',
        'scim_user',
        async () => null
      ),
      shared.authorizeInternalServiceRequest(
        await request({ workload: 'cloud-agent-next', scope: 'web:byoc-credentials.read' }),
        'byoc_credentials_read',
        'byoc_connections',
        async () => null
      ),
      usage.authorizeUsageRecordRequest(
        await request(
          { workload: 'usage-ingest', scope: STS_USAGE_RECORD.scope },
          { 'x-usage-write-source': 'queue' }
        ),
        '/api/internal/usage/record'
      ),
    ]);
    expect(results.map(result => (result instanceof Response ? result.status : result))).toEqual([
      { credential: 'sts', scope: 'web:scim.sync' },
      { credential: 'sts', scope: 'web:byoc-credentials.read' },
      null,
    ]);
    expect(keySetFetches.slice(before)).toEqual([`${LOCAL_STS_ISSUER}${JWKS_PATH}`]);
  });
});

describe('the usage record writers', () => {
  type Post = (request: NextRequest) => Promise<Response>;

  async function send(post: Post, path: string, headers: Record<string, string>) {
    const request = new NextRequest(`${ORIGIN}${path}`, {
      method: 'POST',
      headers,
      body: 'not json',
    });
    const response = await post(request);
    return {
      status: response.status,
      body: (await response.json()) as unknown,
      read: request.bodyUsed,
    };
  }

  const admitted = { status: 400, body: { error: 'Invalid body' }, read: true };
  const CLASSIFIER = { workload: 'auto-routing', scope: 'web:usage.classifier.record' };
  const GRADER = { workload: 'auto-routing-benchmark', scope: 'web:usage.benchmark-grader.record' };
  const HANDOFF = { workload: 'ai-gateway', scope: 'web:usage.region-handoff.record' };
  const QUEUE = { workload: 'usage-ingest', scope: STS_USAGE_RECORD.scope };
  const record = '/api/internal/usage/record';

  it('admits each writer only with its own source', async () => {
    expect(await send(recordUsage, record, await bearer(CLASSIFIER))).toEqual(admitted);
    expect(await send(recordUsage, record, await bearer(GRADER))).toEqual(admitted);
    expect(
      await send(recordUsage, record, {
        ...(await bearer(HANDOFF)),
        'x-usage-write-source': 'region_handoff',
      })
    ).toEqual(admitted);
    expect(await send(recordEnkryptUsage, ENKRYPT_USAGE_WRITE_PATH, await bearer(HANDOFF))).toEqual(
      admitted
    );
    expect(
      await send(recordUsage, record, { ...(await bearer(QUEUE)), 'x-usage-write-source': 'queue' })
    ).toEqual(admitted);
  });

  it.each([
    ['the classifier claiming the queue', recordUsage, record, CLASSIFIER, 'queue'],
    ['the grader claiming a region handoff', recordUsage, record, GRADER, 'region_handoff'],
    ['a region handoff without its source', recordUsage, record, HANDOFF, null],
    ['a region handoff claiming the queue', recordUsage, record, HANDOFF, 'queue'],
    ['the queue without its source', recordUsage, record, QUEUE, null],
    ['a region handoff on Exa', recordExaUsage, EXA_USAGE_WRITE_PATH, HANDOFF, null],
    ['the classifier on Enkrypt', recordEnkryptUsage, ENKRYPT_USAGE_WRITE_PATH, CLASSIFIER, null],
    [
      'the classifier scope from the gateway',
      recordUsage,
      record,
      { ...CLASSIFIER, workload: 'ai-gateway' },
      null,
    ],
  ] as const)('refuses %s with 403 before the body', async (_name, post, path, options, source) => {
    const headers = await bearer(options);
    if (source !== null) headers['x-usage-write-source'] = source;
    const result = await send(post, path, headers);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: 'insufficient_scope' });
    expect(result.read).toBe(false);
  });
});

describe('security notifications bind each scope to its body', () => {
  const METADATA_URL = `${ORIGIN}/.well-known/oauth-protected-resource/api/internal`;

  const lifecycleBody = {
    event: 'analysis_completed',
    findingId: crypto.randomUUID(),
    scope: 'personal',
    recipientUserIds: ['user-1'],
  };

  async function post(scope: TokenOptions, body: unknown) {
    const request = new NextRequest(`${ORIGIN}/api/internal/security-agent/notifications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await bearer(scope)) },
      body: JSON.stringify(body),
    });
    return securityNotification(request);
  }

  const DISPATCH = {
    workload: 'cloudflare-security-sync',
    scope: 'web:security-notifications.dispatch',
  };
  const LIFECYCLE = {
    workload: 'security-auto-analysis',
    scope: 'web:security-notifications.lifecycle',
  };

  it('admits a lifecycle event under the lifecycle scope', async () => {
    const user = await insertTestUser();
    const [finding] = await db
      .insert(security_findings)
      .values({
        owned_by_user_id: user.id,
        repo_full_name: 'fixture/lifecycle',
        source: 'dependabot',
        source_id: crypto.randomUUID(),
        severity: 'low',
        package_name: 'fixture-package',
        package_ecosystem: 'npm',
        title: 'Fixture finding',
        status: 'open',
      })
      .returning({ id: security_findings.id });
    try {
      const response = await post(LIFECYCLE, {
        ...lifecycleBody,
        findingId: finding.id,
        recipientUserIds: [user.id],
      });
      expect(response.status).toBe(200);
      expect(jest.mocked(dispatchSecurityLifecyclePush)).toHaveBeenCalledTimes(1);
    } finally {
      await db.delete(security_findings).where(eq(security_findings.id, finding.id));
    }
  });

  it('refuses a lifecycle event under the dispatch scope and a dispatch under the lifecycle scope', async () => {
    jest.mocked(dispatchSecurityLifecyclePush).mockClear();
    const lifecycleAsDispatch = await post(DISPATCH, lifecycleBody);
    expect(lifecycleAsDispatch.status).toBe(403);
    expect(await lifecycleAsDispatch.json()).toEqual({
      error: 'insufficient_scope',
      scope: LIFECYCLE.scope,
    });
    expect(lifecycleAsDispatch.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${LIFECYCLE.scope}", resource_metadata="${METADATA_URL}"`
    );
    const dispatchAsLifecycle = await post(LIFECYCLE, { notificationId: crypto.randomUUID() });
    expect(dispatchAsLifecycle.status).toBe(403);
    expect(await dispatchAsLifecycle.json()).toEqual({
      error: 'insufficient_scope',
      scope: DISPATCH.scope,
    });
    expect(dispatchAsLifecycle.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${DISPATCH.scope}", resource_metadata="${METADATA_URL}"`
    );
    expect(jest.mocked(dispatchSecurityLifecyclePush)).not.toHaveBeenCalled();
  });
});

describe('the /api/internal protected-resource metadata', () => {
  const METADATA_URL = `${ORIGIN}/.well-known/oauth-protected-resource/api/internal`;

  it('advertises production strict scopes without a selector and includes enabled dual scopes', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockStsConfig.STS_URL = STS_ISSUERS.production;
    const before = keySetFetches.length;

    const response = await internalResourceMetadata();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const metadata = (await response.json()) as { scopes_supported: string[] };
    expect(metadata).toEqual({
      resource: `${APP_URL}/api/internal`,
      authorization_servers: [STS_ISSUERS.production],
      scopes_supported: expect.arrayContaining([
        'web:byoc-credentials.read',
        'web:scim.sync',
        'web:security-notifications.dispatch',
        'web:security-notifications.lifecycle',
        'web:code-review.status-callback',
        'web:models-health.read',
        'web:kiloclaw.billing-side-effects.write',
        'web:kiloclaw.instance-ready.write',
        'web:kiloclaw.scheduled-actions.write',
        // Standalone `/api/internal/*` routes that verify their own STS token.
        'web:bot-link.validate',
        'web:cloud-agent-bot.authorize',
        'web:work-grant-link.validate',
        'web:cloud-agent-automation.authorize',
        'web:uts-sign-in.create',
        'web:uts-sign-in.link',
        'web:uts-sign-in.resolve',
        'web:uts-sso.resolve',
        'web:uts-orgs.list',
        'web:security-analysis.principal.resolve',
      ]),
      bearer_methods_supported: ['header'],
    });
    // The retired mint leaves the document with its route.
    expect(metadata.scopes_supported).not.toContain('web:bot-token.watch.mint');
    expect(metadata.scopes_supported).not.toContain('web:bot-token.benchmark.mint');
    // pages-auth routes have their own resource document under /api/pages-auth.
    expect(metadata.scopes_supported).not.toContain('web:pages-auth.exchange');
    expect(metadata.scopes_supported).not.toContain('web:pages-auth.organization-members.read');
    expect(keySetFetches).toHaveLength(before);
  });

  it('never advertises the retired bot mint scopes', async () => {
    const document = (await (await internalResourceMetadata()).json()) as {
      scopes_supported: string[];
    };

    expect(document.scopes_supported).not.toContain('web:bot-token.watch.mint');
    expect(document.scopes_supported).not.toContain('web:bot-token.benchmark.mint');
  });

  it('is a 404 without an STS deployment', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';

    expect((await internalResourceMetadata()).status).toBe(404);
  });

  it('is the document a real route challenge names, and that document covers the route', async () => {
    const target = `${ORIGIN}/api/internal/security-agent/notifications`;

    const refused = await securityNotification(
      new NextRequest(target, {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer invalid' },
      })
    );

    expect(refused.status).toBe(401);
    const named = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate') ?? '');
    expect(named?.[1]).toBe(METADATA_URL);
    const document = (await (await internalResourceMetadata()).json()) as {
      resource: string;
      scopes_supported: string[];
    };
    expect(target.startsWith(`${document.resource}/`)).toBe(true);
    expect(document.scopes_supported).toEqual(
      expect.arrayContaining(Object.values(SECURITY_NOTIFICATIONS_SCOPES))
    );
  });

  it('stays separate from the UTS kilo-api document at the origin root', async () => {
    const refused = await authorize('scim_sync', { authorization: 'Bearer invalid' });

    const challenge = (refused.result as Response).headers.get('www-authenticate') ?? '';
    expect(challenge).toContain(`resource_metadata="${METADATA_URL}"`);
    expect(challenge).not.toContain(`"${ORIGIN}/.well-known/oauth-protected-resource"`);
    // The UTS document is unpublished while UTS is not accepted, whatever the STS edges do.
    expect((await utsResourceMetadata()).status).toBe(404);
  });
});

describe('a local run using the loopback issuer', () => {
  it('refuses a token from a foreign issuer', async () => {
    const outcome = await authorize(
      'scim_sync',
      await bearer({ ...SCIM, issuer: 'https://sts.example.test' })
    );

    await expectRefused(outcome, 401, { error: 'invalid_token' });
    expect(outcome.legacyCalls).toBe(0);
  });

  it('names the local issuer in the protected-resource metadata', async () => {
    const document = (await (await internalResourceMetadata()).json()) as {
      authorization_servers: string[];
    };

    expect(document.authorization_servers).toEqual([LOCAL_STS_ISSUER]);
  });
});
