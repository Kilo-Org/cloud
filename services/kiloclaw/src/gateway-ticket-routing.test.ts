import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MintBinding } from '@kilocode/service-token-client';
import type * as WorkerDatabase from './db';
import {
  KiloClawAccessConsumeSchema,
  UTS_KILOCLAW_ACCESS_CONSUME_PATH,
  UTS_KILOCLAW_ACCESS_CONSUME_SCOPE,
} from '@kilocode/uts-contracts';

const database = vi.hoisted(() => ({
  getActivePersonalInstance: vi.fn(),
  getInstanceById: vi.fn(),
  isGatewayAccountEligible: vi.fn(),
  validateAndRedeemAccessCode: vi.fn(),
}));
vi.mock('./db', async importOriginal => ({
  ...(await importOriginal<typeof WorkerDatabase>()),
  ...database,
  getWorkerDb: vi.fn(),
}));
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));
vi.mock('./middleware/analytics', () => ({
  timingMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('./routes', async () => {
  const { Hono } = await import('hono');
  const { accessGatewayRoutes } = await import('./routes/access-gateway');
  const empty = new Hono();
  const kiloclaw = new Hono().get('/test', c => c.text('account data'));
  return {
    accessGatewayRoutes,
    publicRoutes: empty,
    api: empty,
    kiloclaw,
    platform: empty,
    controller: empty,
  };
});

import { app } from './index';
import {
  GATEWAY_SESSION_COOKIE,
  GATEWAY_SESSION_MAX_AGE,
  gatewaySessionDigest,
} from './auth/gateway-session';
import { hostnameLabelFromSandboxId } from './auth/hostname-label';
import { sandboxIdFromUserId } from './auth/sandbox-id';

const instanceId = '11111111-1111-4111-8111-111111111111';
const sandboxId = `ki_${instanceId.replaceAll('-', '')}`;
const host = `i-${sandboxId.slice(3)}.claw.test:8443`;
const root = `https://${host}`;
const orgId = '22222222-2222-4222-8222-222222222222';
const userId = 'synthetic-assignee';
const ticket = 'A'.repeat(43);
const workloadCredential = 'synthetic-sts-credential';
const row = { id: instanceId, sandboxId, userId, orgId };
const provisionedAt = 10;
const bound = JSON.stringify([host, instanceId, userId, orgId, sandboxId, provisionedAt]);

function fixture(legacyHost = false) {
  const target = legacyHost ? { ...row, orgId: null, sandboxId: sandboxIdFromUserId(userId) } : row;
  const expectedHost = legacyHost
    ? `${hostnameLabelFromSandboxId(target.sandboxId)}.claw.test:8443`
    : host;
  const doKey = legacyHost ? userId : instanceId;
  const origin = `https://${expectedHost}`;
  const sessions = new Map<string, { scope: string; expiresAt: number }>();
  const status = {
    ...target,
    status: 'running',
    runtimeId: 'machine-fixture',
    controllerCapabilitiesVersion: 2,
    provisionedAt,
  };
  const stub = {
    getStatus: vi.fn(async () => status),
    storeGatewaySession: vi.fn(
      async (digest: string, _: string, __: string, scope: string, expiresAt: number) => {
        sessions.set(digest, { scope, expiresAt });
        return true;
      }
    ),
    getGatewaySessionRoutingTarget: vi.fn(
      async (digest: string, _: string, __: string, scope: string) => {
        const session = sessions.get(digest);
        if (session?.scope !== scope || session.expiresAt <= Date.now()) return null;
        return {
          origin: 'http://127.0.0.1:9876',
          headers: { 'fly-force-instance-id': status.runtimeId },
        };
      }
    ),
  };
  let consumed = false;
  const consume = vi.fn(async (request: Request) => {
    const parsed = KiloClawAccessConsumeSchema.parse(await request.json());
    if (
      new URL(request.url).pathname !== UTS_KILOCLAW_ACCESS_CONSUME_PATH ||
      request.headers.get('authorization') !== `Bearer ${workloadCredential}`
    )
      return new Response(null, { status: 403 });
    if (
      consumed ||
      parsed.ticket !== ticket ||
      parsed.instance_id !== instanceId ||
      parsed.user_id !== userId ||
      parsed.org !== target.orgId ||
      parsed.host !== expectedHost
    )
      return new Response(null, { status: 404 });
    consumed = true;
    return new Response(null, { status: 204 });
  });
  const mintTokens = vi.fn<MintBinding['mintTokens']>(async () => ({
    status: 'ok',
    tokens: [
      {
        status: 'issued',
        audience: 'uts',
        scope: UTS_KILOCLAW_ACCESS_CONSUME_SCOPE,
        token: workloadCredential,
        jti: 'synthetic-sts-id',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  }));
  const env = {
    UTS_KILOCLAW_ACCESS_TICKETS: 'true',
    STS: { mintTokens },
    UTS_ACCESS_TICKETS: { fetch: consume },
    GATEWAY_TOKEN_SECRET: 'synthetic-gateway-fixture',
    KILOCLAW_INSTANCE_HOST_SUFFIX: '.claw.test:8443',
    KILOCLAW_INSTANCE_URL_SCHEME: 'https',
    HYPERDRIVE: { connectionString: 'postgresql://127.0.0.1:5432/fixture' },
    KILOCLAW_INSTANCE: {
      idFromName: (key: string) => key,
      get: (key: string) => (key === doKey ? stub : null),
    },
  };
  database.getInstanceById
    .mockReset()
    .mockImplementation(async (_, id) => (id === instanceId ? target : null));
  database.getActivePersonalInstance
    .mockReset()
    .mockImplementation(async (_, user) => (user === userId ? target : null));
  database.isGatewayAccountEligible.mockReset().mockResolvedValue(true);
  database.validateAndRedeemAccessCode.mockReset();
  const post = (fields: Record<string, string> = { ticket, instanceId }, targetOrigin = origin) =>
    app.request(
      `${targetOrigin}/kilo-access-gateway`,
      { method: 'POST', body: new URLSearchParams(fields) },
      env
    );
  return { env, post, status, consume, sessions, mintTokens, origin };
}

afterEach(() => vi.unstubAllGlobals());

describe('access ticket and scoped gateway route', () => {
  it('redeems just one concurrent ticket, then pins HTTP and WS to that sandbox without forwarding the session', async () => {
    const { env, post, sessions } = fixture();
    const responses = await Promise.all([post(), post()]);
    expect(responses.map(r => r.status).sort()).toEqual([303, 401]);
    const [accepted] = responses.filter(r => r.status === 303);
    if (!accepted) throw new Error('Missing accepted response');
    const setCookie = accepted.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^__Host-kiloclaw-gateway=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).not.toContain('Domain');
    const location = accepted.headers.get('location') ?? '';
    expect(location).toMatch(/^\/#token=/);
    const authorization = `Bearer ${location.slice('/#token='.length)}`;
    expect(accepted.headers.get('cache-control')).toBe('no-store');
    const cookie = setCookie.split(';')[0] ?? '';
    const session = cookie.slice(GATEWAY_SESSION_COOKIE.length + 1);
    const digest = await gatewaySessionDigest(session);
    expect([...sessions.keys()]).toEqual([digest]);
    expect(digest).not.toBe(session);
    expect(sessions.get(digest)?.scope).toBe(bound);
    expect(sessions.get(digest)?.expiresAt).toBeLessThanOrEqual(
      Date.now() + GATEWAY_SESSION_MAX_AGE * 1000
    );
    const upstream = vi.fn(
      async (_url: string, _init: RequestInit) => new Response('synthetic sandbox')
    );
    vi.stubGlobal('fetch', upstream);
    const http = await app.request(
      `${root}/_kilo/config/read`,
      { headers: { cookie, authorization } },
      env
    );
    expect(await http.text()).toBe('synthetic sandbox');
    const websocket = await app.request(
      `${root}/`,
      { headers: { cookie, upgrade: 'websocket', authorization: `Bearer ${workloadCredential}` } },
      env
    );
    expect(websocket.status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const [url, init] of upstream.mock.calls) {
      expect(new URL(url).origin).toBe('http://127.0.0.1:9876');
      const headers = new Headers(init.headers);
      expect(headers.get('fly-force-instance-id')).toBe('machine-fixture');
      expect(headers.has('cookie')).toBe(false);
    }
    expect(new Headers(upstream.mock.calls[0]?.[1].headers).get('authorization')).toBe(
      authorization
    );
    const upgradeHeaders = new Headers(upstream.mock.calls[1]?.[1].headers);
    expect(upgradeHeaders.get('upgrade')).toBe('websocket');
    expect(upgradeHeaders.has('authorization')).toBe(false);
    for (const url of [
      `${root}/api/kiloclaw/test`,
      `${root}/i/${instanceId}/`,
      'https://shared.claw.test:8443/',
    ]) {
      expect((await app.request(url, { headers: { cookie } }, env)).status).toBe(401);
    }
    const invalidCookies = [
      `${GATEWAY_SESSION_COOKIE}=?`,
      `${cookie}; ${cookie}`,
      `bad=1, ${cookie}`,
    ];
    for (const invalid of invalidCookies) {
      expect((await app.request(root, { headers: { cookie: invalid } }, env)).status).toBe(401);
    }
    database.isGatewayAccountEligible.mockResolvedValue(false);
    expect((await app.request(root, { headers: { cookie } }, env)).status).toBe(401);
    database.isGatewayAccountEligible.mockResolvedValue(true);
    const stored = sessions.get(digest);
    if (!stored) throw new Error('Missing accepted session');
    stored.expiresAt = Date.now() - 1;
    expect((await app.request(root, { headers: { cookie } }, env)).status).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('resumes a ticket-backed session on the canonical per-user instance hostname', async () => {
    const { env, post, origin } = fixture(true);
    const accepted = await post();
    expect(accepted.status).toBe(303);
    const cookie = accepted.headers.get('set-cookie')?.split(';')[0] ?? '';
    const upstream = vi.fn(async () => new Response('legacy-keyed sandbox'));
    vi.stubGlobal('fetch', upstream);
    const response = await app.request(origin, { headers: { cookie } }, env);
    expect(await response.text()).toBe('legacy-keyed sandbox');
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed and mixed input, host/instance mismatches, and ineligible accounts before consuming', async () => {
    const { post, status, consume } = fixture();
    expect((await post({ ticket, instanceId, userId })).status).toBe(400);
    expect((await post({ ticket, instanceId, code: 'FAKE0-FAKE0' })).status).toBe(400);
    expect((await post({ instanceId })).status).toBe(400);
    expect((await post({ ticket: 'invalid', instanceId })).status).toBe(400);
    expect((await post({ ticket, instanceId: orgId })).status).toBe(401);
    expect((await post({ ticket, instanceId }, 'https://shared.claw.test:8443')).status).toBe(401);
    expect((await post({ ticket, instanceId }, `http://${host}`)).status).toBe(401);
    status.userId = 'reassigned';
    expect((await post()).status).toBe(401);
    status.userId = userId;
    status.orgId = instanceId;
    expect((await post()).status).toBe(401);
    status.orgId = orgId;
    status.controllerCapabilitiesVersion = 1;
    expect((await post()).status).toBe(401);
    status.controllerCapabilitiesVersion = 2;
    database.isGatewayAccountEligible.mockResolvedValue(false);
    expect((await post()).status).toBe(401);
    expect(consume).not.toHaveBeenCalled();
    expect(database.validateAndRedeemAccessCode).not.toHaveBeenCalled();
  });

  it('fails closed when disabled or the issuer binding is absent or unavailable', async () => {
    const { post, env, mintTokens, consume } = fixture();
    env.UTS_KILOCLAW_ACCESS_TICKETS = 'false';
    expect((await post()).status).toBe(503);
    env.UTS_KILOCLAW_ACCESS_TICKETS = 'true';
    const { UTS_ACCESS_TICKETS: _, ...missingBinding } = env;
    expect(
      (
        await app.request(
          `${root}/kilo-access-gateway`,
          {
            method: 'POST',
            body: new URLSearchParams({ ticket, instanceId }),
          },
          missingBinding
        )
      ).status
    ).toBe(503);
    expect(mintTokens).not.toHaveBeenCalled();
    consume.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const unavailable = await post();
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.has('set-cookie')).toBe(false);
    expect((await post()).status).toBe(303);
  });
});
