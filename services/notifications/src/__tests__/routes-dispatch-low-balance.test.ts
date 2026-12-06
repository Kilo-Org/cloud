import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchInternalPushCore } from '../lib/internal-dispatch-push';
import { NotificationsService } from '../index';
import { serviceClaims, signToken, testSigner, type TestSigner } from './sts-token-fixture';

vi.mock('../lib/internal-dispatch-push', () => ({
  dispatchInternalPushCore: vi.fn(async () => ({
    perRecipient: [{ userId: 'user-a', outcome: 'delivered' as const }],
  })),
}));

const dispatchCore = vi.mocked(dispatchInternalPushCore);

const DISPATCH_PATH = '/internal/v1/dispatch';
const METADATA_PATH = '/.well-known/oauth-protected-resource/internal';
const ORIGIN = 'http://127.0.0.1:8765';
const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LOW_BALANCE_SCOPE = 'notifications:low-balance.dispatch';
const INTERNAL_CALL_SCOPE = 'notifications:internal.call';
const LEGACY_SECRET = 'legacy-internal-value';
const STS_MODE = {
  INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
  STS_ENVIRONMENT: 'production',
  STS_RESOURCE_ORIGIN: ORIGIN,
};
/** The gateway contract's own switch: the production value, and the only one that enables it. */
const LOW_BALANCE_STS = { LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT: 'sts-only' };
const LOW_BALANCE_BODY = {
  kind: 'low_balance' as const,
  recipientUserIds: ['user-a'],
  organizationId: 'org-1',
  organizationName: 'Acme Corp',
  minimumBalanceUsd: 10,
};
const OTHER_KIND_BODY = {
  kind: 'agent_briefing' as const,
  userId: 'user-a',
  localDate: '2026-12-01',
  expiresAt: '2026-12-02T00:00:00.000Z',
};

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  resetInternalAuthObservation();
  dispatchCore.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      return new Response('unexpected', { status: 599 });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function bearer(workload: string, scope: string, overrides: Record<string, unknown> = {}) {
  return signToken(signer, {
    ...serviceClaims({ issuer: ISSUER, workload, audience: 'notifications', scope }),
    ...overrides,
  });
}

function stsEnv(vars: Record<string, string | undefined> = {}) {
  return { ...env, WORKER_ENV: 'development', ...STS_MODE, ...vars };
}

async function sendRaw(serviceEnv: object, body: string, credentials?: Record<string, string>) {
  const request = new Request(`${ORIGIN}${DISPATCH_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...credentials },
    body,
  });
  const ctx = createExecutionContext();
  const response = await new NotificationsService(ctx, serviceEnv as never).fetch(request);
  await waitOnExecutionContext(ctx);
  return response;
}

async function send(
  serviceEnv: object,
  init: { body: unknown; credentials?: Record<string, string> }
) {
  const response = await sendRaw(serviceEnv, JSON.stringify(init.body), init.credentials);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function metadata(serviceEnv: object) {
  const request = new Request(`${ORIGIN}${METADATA_PATH}`);
  const ctx = createExecutionContext();
  const response = await new NotificationsService(ctx, serviceEnv as never).fetch(request);
  const body: unknown = await response.json().catch(() => null);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body };
}

describe('POST /internal/v1/dispatch with the gateway switch dormant', () => {
  it.each([undefined, '', 'disabled', 'legacy-only', 'legacy-and-sts', 'LEGACY-AND-STS'])(
    'refuses the gateway scope while %j enables no contract for it',
    async value => {
      // Only the exact production value enables the overlay; these are the pre-switch and
      // unrelated settings a deployment may still carry.
      const vars = { LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT: value };
      const result = await send(stsEnv(vars), {
        body: LOW_BALANCE_BODY,
        credentials: { authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}` },
      });

      // The web contract decides the request, exactly as before this branch.
      expect(result).toEqual({
        status: 403,
        body: { error: 'insufficient_scope', scope: INTERNAL_CALL_SCOPE },
      });
      expect(dispatchCore).not.toHaveBeenCalled();
      expect(await metadata(stsEnv(vars))).toMatchObject({
        status: 200,
        body: { resource: `${ORIGIN}/internal`, scopes_supported: [INTERNAL_CALL_SCOPE] },
      });
    }
  );

  it('requires STS on the Web route and publishes its discovery when both selectors are absent', async () => {
    const defaults = stsEnv({
      INTERNAL_CREDENTIAL_ACCEPT: undefined,
      LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT: undefined,
    });
    expect(await metadata(defaults)).toMatchObject({
      status: 200,
      body: { resource: `${ORIGIN}/internal`, scopes_supported: [INTERNAL_CALL_SCOPE] },
    });

    // The production Web profile admits the Web workload's own STS token and dispatches.
    expect(
      await send(defaults, {
        body: LOW_BALANCE_BODY,
        credentials: { authorization: `Bearer ${await bearer('web', INTERNAL_CALL_SCOPE)}` },
      })
    ).toMatchObject({ status: 200 });
    expect(dispatchCore).toHaveBeenCalledOnce();

    // The Gateway's own scope is not the Web route's contract: it is a wrong scope, not a 401.
    expect(
      await send(defaults, {
        body: LOW_BALANCE_BODY,
        credentials: { authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}` },
      })
    ).toEqual({
      status: 403,
      body: { error: 'insufficient_scope', scope: INTERNAL_CALL_SCOPE },
    });

    // The shared secret is refused in the production Web profile.
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    expect(
      await send(defaults, {
        body: LOW_BALANCE_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 401 });
    expect(dispatchCore).toHaveBeenCalledOnce();
  });

  it("keeps the web app's every-kind STS dispatch and refuses its legacy secret", async () => {
    const web = stsEnv();
    const webBearer = { authorization: `Bearer ${await bearer('web', INTERNAL_CALL_SCOPE)}` };

    expect(await send(web, { body: LOW_BALANCE_BODY, credentials: webBearer })).toMatchObject({
      status: 200,
    });
    expect(await send(web, { body: OTHER_KIND_BODY, credentials: webBearer })).toMatchObject({
      status: 200,
    });

    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    expect(
      await send(web, {
        body: LOW_BALANCE_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 401 });
    expect(
      await send(web, {
        body: OTHER_KIND_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 401 });
    expect(dispatchCore).toHaveBeenCalledTimes(2);
  });
});

describe('Gateway dispatch authorization precedes parsing and is counted only after kind admission', () => {
  it('keeps the raw auth failure ahead of malformed JSON', async () => {
    const signed = await bearer('ai-gateway', LOW_BALANCE_SCOPE);
    const [header, payload, signature] = signed.split('.');
    if (signature === undefined) throw new Error('Malformed test token');
    const replacement = signature.startsWith('A') ? 'B' : 'A';
    const tampered = `${header}.${payload}.${replacement}${signature.slice(1)}`;
    const refused = await sendRaw(stsEnv(LOW_BALANCE_STS), '{', {
      authorization: `Bearer ${tampered}`,
    });

    expect(refused.status).toBe(401);
    expect(await refused.text()).toBe('{"error":"invalid_token"}');
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(refused.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${ORIGIN}${METADATA_PATH}"`
    );
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('reads the counter binding only after authorizing low-balance dispatch', async () => {
    const counter = { writeDataPoint: vi.fn() };
    const readCounter = vi.fn(() => counter);
    const vars = {
      ...stsEnv(LOW_BALANCE_STS),
      get INTERNAL_AUTH_COUNTER() {
        return readCounter();
      },
    };
    const credentials = {
      authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}`,
    };
    const malformed = await sendRaw(vars, '{', credentials);
    expect({
      status: malformed.status,
      body: await malformed.text(),
      challenge: malformed.headers.get('www-authenticate'),
      cache: malformed.headers.get('cache-control'),
      contentType: malformed.headers.get('content-type'),
    }).toEqual({
      status: 400,
      body: '{"error":"Invalid body"}',
      challenge: null,
      cache: null,
      contentType: 'application/json',
    });
    const otherKind = await send(vars, { body: OTHER_KIND_BODY, credentials });
    expect(otherKind.status).toBe(403);
    expect(otherKind.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${LOW_BALANCE_SCOPE}", resource_metadata="${ORIGIN}${METADATA_PATH}"`
    );
    expect(otherKind.headers.get('cache-control')).toBe('no-store');
    expect({
      dispatches: dispatchCore.mock.calls.length,
      counterReads: readCounter.mock.calls.length,
      writes: counter.writeDataPoint.mock.calls.length,
    }).toEqual({ dispatches: 0, counterReads: 0, writes: 0 });
    expect((await send(vars, { body: LOW_BALANCE_BODY, credentials })).status).toBe(200);
    expect({
      reads: readCounter.mock.calls.length,
      writes: counter.writeDataPoint.mock.calls,
    }).toEqual({
      reads: 1,
      writes: [
        [
          expect.objectContaining({
            blobs: ['notifications', 'low_balance_dispatch', 'sts', 'ai-gateway'],
            doubles: [1],
          }),
        ],
      ],
    });
  });
});

describe('POST /internal/v1/dispatch with the gateway switch sts-only', () => {
  const gatewaySts = () => stsEnv(LOW_BALANCE_STS);

  it("admits the AI gateway's organization low-balance alert on its own scope", async () => {
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: { authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}` },
    });

    expect(result).toEqual({
      status: 200,
      body: { perRecipient: [{ userId: 'user-a', outcome: 'delivered' }] },
    });
    expect(dispatchCore).toHaveBeenCalledOnce();
    expect(dispatchCore.mock.calls[0]?.[0]).toMatchObject({ kind: 'low_balance' });
  });

  it.each([
    ['legacy-only', 200, 2, [INTERNAL_CALL_SCOPE, LOW_BALANCE_SCOPE]],
    ['disabled', 401, 1, [LOW_BALANCE_SCOPE]],
  ] as const)(
    'applies the production Web profile with Web switch %s',
    async (mode, webStatus, calls, scopes) => {
      const vars = stsEnv({ ...LOW_BALANCE_STS, INTERNAL_CREDENTIAL_ACCEPT: mode });
      const readLegacy = vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
      const gatewayBearer = `bEaReR  ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}`;
      const webBearer = `Bearer ${await bearer('web', INTERNAL_CALL_SCOPE)}`;

      expect(
        await send(vars, { body: LOW_BALANCE_BODY, credentials: { authorization: gatewayBearer } })
      ).toMatchObject({ status: 200 });
      expect(readLegacy).not.toHaveBeenCalled();

      expect(
        await send(vars, { body: LOW_BALANCE_BODY, credentials: { authorization: webBearer } })
      ).toMatchObject({ status: webStatus });
      expect(
        await send(vars, {
          body: LOW_BALANCE_BODY,
          credentials: { 'X-Internal-Secret': LEGACY_SECRET },
        })
      ).toMatchObject({ status: 401 });
      expect(dispatchCore).toHaveBeenCalledTimes(calls);

      expect(await metadata(vars)).toMatchObject({
        status: 200,
        body: { resource: `${ORIGIN}/internal`, scopes_supported: scopes },
      });
    }
  );

  it('refuses the Gateway scope signed by a key outside the trusted JWKS', async () => {
    const vars = stsEnv({ ...LOW_BALANCE_STS, INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only' });
    const untrustedSigner = await testSigner(signer.kid);
    const token = await signToken(
      untrustedSigner,
      serviceClaims({
        issuer: ISSUER,
        workload: 'ai-gateway',
        audience: 'notifications',
        scope: LOW_BALANCE_SCOPE,
      })
    );

    expect(
      await send(vars, {
        body: LOW_BALANCE_BODY,
        credentials: { authorization: `Bearer ${token}` },
      })
    ).toMatchObject({ status: 401, body: { error: 'invalid_token' } });
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('refuses a wrong audience and mixed credentials without trying the Web legacy secret', async () => {
    const vars = stsEnv({ ...LOW_BALANCE_STS, INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only' });
    const readLegacy = vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    const wrongAudience = await bearer('ai-gateway', LOW_BALANCE_SCOPE, { aud: 'ai-gateway' });

    expect(
      await send(vars, {
        body: LOW_BALANCE_BODY,
        credentials: { authorization: `Bearer ${wrongAudience}` },
      })
    ).toEqual({ status: 403, body: { error: 'insufficient_scope', scope: LOW_BALANCE_SCOPE } });
    expect(
      await send(vars, {
        body: LOW_BALANCE_BODY,
        credentials: {
          authorization: `Bearer ${wrongAudience}`,
          'X-Internal-Secret': LEGACY_SECRET,
        },
      })
    ).toEqual({ status: 400, body: { error: 'invalid_request' } });
    expect(readLegacy).not.toHaveBeenCalled();
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('does not select the Gateway contract from an over-limit signed bearer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const token = await bearer('ai-gateway', LOW_BALANCE_SCOPE, { padding: 'x'.repeat(8_192) });
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: { authorization: `Bearer ${token}` },
    });

    expect(result.status).toBe(401);
    expect(warn.mock.calls.map(call => String(call[0]))).toContain(
      JSON.stringify({
        event: 'internal_receiver_sts_refused',
        receiver: 'notifications',
        route: 'dispatch',
        status: 401,
        reason: 'credential_too_long',
      })
    );
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('keeps the web app on notifications:internal.call for every dispatch kind', async () => {
    const web = gatewaySts();
    const credentials = { authorization: `Bearer ${await bearer('web', INTERNAL_CALL_SCOPE)}` };

    expect(await send(web, { body: OTHER_KIND_BODY, credentials })).toMatchObject({ status: 200 });
    expect(await send(web, { body: LOW_BALANCE_BODY, credentials })).toMatchObject({ status: 200 });
    expect(dispatchCore).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['agent_briefing', OTHER_KIND_BODY],
    [
      'spend_alert',
      {
        kind: 'spend_alert',
        recipientUserIds: ['user-a'],
        scope: 'organization',
        organizationId: 'org-1',
        alertKind: 'threshold',
        scopeName: 'Acme Corp',
        amountUsd: 42.5,
        thresholdUsd: 40,
        dedupeKey: 'org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
      },
    ],
    [
      'security_finding',
      {
        kind: 'security_finding',
        recipientUserId: 'user-a',
        notificationId: 'notif-1',
        findingId: 'finding-1',
        scope: 'org-1',
        notificationKind: 'new_finding',
        severity: 'critical',
        repoFullName: 'acme/api',
        title: 'SQL injection in login',
      },
    ],
    [
      'security_lifecycle',
      {
        kind: 'security_lifecycle',
        event: 'remediation_pr_opened',
        findingId: 'finding-1',
        scope: 'org-1',
        remediationId: 'remediation-1',
        prUrl: 'https://github.com/acme/api/pull/42',
        recipientUserIds: ['user-a'],
      },
    ],
  ] as const)(
    'refuses the low-balance scope a %s dispatch and counts no acceptance',
    async (kind, body) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const counter = { writeDataPoint: vi.fn() };
      const response = await sendRaw(
        { ...gatewaySts(), INTERNAL_AUTH_COUNTER: counter },
        JSON.stringify(body),
        { authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}` }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'insufficient_scope',
        scope: INTERNAL_CALL_SCOPE,
      });
      expect(response.headers.get('www-authenticate')).toBe(
        `Bearer error="insufficient_scope", scope="${INTERNAL_CALL_SCOPE}", resource_metadata="${ORIGIN}${METADATA_PATH}"`
      );
      expect(dispatchCore).not.toHaveBeenCalled();
      expect(counter.writeDataPoint).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(call => String(call[0]))).toContain(
        JSON.stringify({
          event: 'notifications_dispatch_kind_refused',
          route: 'low_balance_dispatch',
          kind,
        })
      );
    }
  );

  it('omits the scope hint when the Web edge admits no STS token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === `${STS_ISSUERS.staging}/.well-known/jwks.json`) {
          return Response.json(signer.jwks);
        }
        return new Response('unexpected', { status: 599 });
      })
    );
    const staging = stsEnv({
      ...LOW_BALANCE_STS,
      STS_ENVIRONMENT: 'staging',
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only',
    });
    const response = await sendRaw(staging, JSON.stringify(OTHER_KIND_BODY), {
      authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE, {
        iss: STS_ISSUERS.staging,
        env: 'staging',
      })}`,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'insufficient_scope' });
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", resource_metadata="${ORIGIN}${METADATA_PATH}"`
    );
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('refuses mixed Gateway STS and shared-secret credentials without reading the secret', async () => {
    const readLegacy = vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: {
        authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}`,
        'X-Internal-Secret': LEGACY_SECRET,
      },
    });

    expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
    expect(readLegacy).not.toHaveBeenCalled();
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('never admits the shared secret on the Gateway low-balance contract', async () => {
    const readLegacy = vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: { 'X-Internal-Secret': LEGACY_SECRET },
    });

    expect(result.status).toBe(401);
    expect(readLegacy).not.toHaveBeenCalled();
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('refuses the low-balance scope to the web workload', async () => {
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: { authorization: `Bearer ${await bearer('web', LOW_BALANCE_SCOPE)}` },
    });

    expect(result).toEqual({
      status: 403,
      body: { error: 'insufficient_scope', scope: LOW_BALANCE_SCOPE },
    });
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('refuses notifications:internal.call to the AI gateway', async () => {
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: { authorization: `Bearer ${await bearer('ai-gateway', INTERNAL_CALL_SCOPE)}` },
    });

    expect(result).toEqual({
      status: 403,
      body: { error: 'insufficient_scope', scope: INTERNAL_CALL_SCOPE },
    });
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('refuses a token minted for another environment', async () => {
    const result = await send(gatewaySts(), {
      body: LOW_BALANCE_BODY,
      credentials: {
        authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE, {
          env: 'staging',
        })}`,
      },
    });

    expect(result.status).toBe(401);
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('refuses the legacy shared secret to the web caller in production', async () => {
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    const web = gatewaySts();

    expect(
      await send(web, {
        body: LOW_BALANCE_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 401 });
    expect(
      await send(web, {
        body: OTHER_KIND_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 401 });
    expect(dispatchCore).not.toHaveBeenCalled();
  });

  it('keeps the legacy shared secret on the staging profile', async () => {
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    const web = { ...gatewaySts(), STS_ENVIRONMENT: 'staging' };

    expect(
      await send(web, {
        body: LOW_BALANCE_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 200 });
    expect(dispatchCore).toHaveBeenCalledTimes(1);
  });

  it('advertises both dispatch scopes in the resource metadata', async () => {
    const result = await metadata(gatewaySts());

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      resource: `${ORIGIN}/internal`,
      scopes_supported: [INTERNAL_CALL_SCOPE, LOW_BALANCE_SCOPE],
    });
  });

  it('publishes only static metadata and never the shared secret', async () => {
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);
    const result = await metadata(stsEnv(LOW_BALANCE_STS));

    expect(result.status).toBe(200);
    expect(Object.keys(result.body as Record<string, unknown>).sort()).toEqual([
      'authorization_servers',
      'bearer_methods_supported',
      'resource',
      'scopes_supported',
    ]);
    expect(JSON.stringify(result.body)).not.toContain(LEGACY_SECRET);
  });
});
