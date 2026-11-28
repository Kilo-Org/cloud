import { createExecutionContext } from 'cloudflare:test';
import {
  STS_ISSUERS,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
} from '@kilocode/sts-contracts';
import type { InternalDispatchRequest } from '@kilocode/notifications';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { dispatchInternalPushCore } from '../lib/internal-dispatch-push';
import { NotificationsService } from '../index';

vi.mock('../lib/internal-dispatch-push', () => ({
  dispatchInternalPushCore: vi.fn(async () => ({
    perRecipient: [{ userId: 'user-a', outcome: 'delivered' as const }],
  })),
}));

const mockDispatchInternalPushCore = vi.mocked(dispatchInternalPushCore);

// The dispatch route under `INTERNAL_CREDENTIAL_ACCEPT`: the web app's `notifications:internal.call`
// for every kind, and the AI gateway's `notifications:low-balance.dispatch` for `low_balance` only.
// Real STS verification against a test key set; only the network and the dispatch core are faked.

const ISSUER = STS_ISSUERS.staging;
const ORIGIN = 'https://notifications.test';
const SECRET = 'test-internal-api-secret';
const INTERNAL_CALL = STS_NOTIFICATIONS_INTERNAL_CALL.scope;
const LOW_BALANCE = STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH.scope;

const WEB = { sub: 'service:web', client_id: 'web', req: 'web' };
const GATEWAY = { sub: 'service:ai-gateway', client_id: 'ai-gateway', req: 'ai-gateway' };

const lowBalanceBody = {
  kind: 'low_balance',
  recipientUserIds: ['user-a'],
  organizationId: 'org-1',
  organizationName: 'Acme Corp',
  minimumBalanceUsd: 10,
};

/**
 * One valid body of EVERY other kind (the type fails when a kind is added): the route parses it,
 * then the kind check refuses it.
 */
const otherKindBodies = {
  spend_alert: {
    kind: 'spend_alert',
    recipientUserIds: ['user-a'],
    scope: 'organization',
    organizationId: 'org-1',
    alertKind: 'threshold',
    scopeName: 'Acme',
    amountUsd: 5,
    thresholdUsd: 5,
    dedupeKey: 'org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
  },
  agent_briefing: {
    kind: 'agent_briefing',
    userId: 'user-a',
    localDate: '2026-10-15',
    expiresAt: '2026-10-15T12:00:00.000Z',
  },
  security_finding: {
    kind: 'security_finding',
    recipientUserId: 'user-a',
    notificationId: 'notification-1',
    findingId: 'finding-1',
    scope: 'org-1',
    notificationKind: 'new_finding',
    severity: 'high',
    repoFullName: 'acme/repo',
    title: 'Prototype pollution',
  },
  security_lifecycle: {
    kind: 'security_lifecycle',
    event: 'analysis_completed',
    findingId: 'finding-1',
    scope: 'org-1',
    recipientUserIds: ['user-a'],
  },
  account_security: {
    kind: 'account_security',
    recipientUserId: 'user-a',
    event: 'device_sign_in_approved',
    idempotencyKey: 'device_sign_in_approved:digest',
    origin: { actor: 'owner', device: 'Firefox on Linux', location: 'Lisbon, PT' },
  },
} satisfies {
  [K in Exclude<InternalDispatchRequest['kind'], 'low_balance'>]: Extract<
    InternalDispatchRequest,
    { kind: K }
  >;
};

let privateKey: CryptoKey;
let kid: string;
let jwks: { keys: Record<string, unknown>[] };
let fetchMock: Mock;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  privateKey = pair.privateKey;
  const exported = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(exported);
  jwks = { keys: [{ ...exported, kid, alg: 'EdDSA', use: 'sig' }] };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetInternalAuthObservation();
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json(jwks);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function token(overrides: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    exp: now + 300,
    aud: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
    iat: now,
    jti: crypto.randomUUID(),
    env: 'staging',
    ...overrides,
  })
    .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
    .sign(privateKey);
}

function setup(mode: string | undefined) {
  const getStub = vi.fn();
  const writeDataPoint = vi.fn();
  const serviceEnv = {
    INTERNAL_API_SECRET: { get: async () => SECRET },
    INTERNAL_CREDENTIAL_ACCEPT: mode,
    STS_ENVIRONMENT: 'staging',
    STS_RESOURCE_ORIGIN: ORIGIN,
    // The closed stage: the route opens no database client.
    WORKER_ENV: 'staging',
    // The accepted-auth counter: one data point per accepted request bucket.
    INTERNAL_AUTH_COUNTER: { writeDataPoint },
    NOTIFICATION_CHANNEL_DO: {
      idFromName: (userId: string) => userId,
      get: getStub,
    },
  };
  const service = new NotificationsService(createExecutionContext(), serviceEnv as never);
  const post = (path: string, headers: Record<string, string>, body: unknown) =>
    service.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
    );
  return {
    dispatch: (headers: Record<string, string>, body: unknown) =>
      post('/internal/v1/dispatch', headers, body),
    glanceableRefresh: (headers: Record<string, string>) =>
      post('/internal/v1/glanceable-refresh', headers, { userId: 'user-a', organizationId: null }),
    metadata: () => service.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`)),
    getStub,
    writeDataPoint,
  };
}

async function bearer(overrides: Record<string, unknown>): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await token(overrides)}` };
}

describe('POST /internal/v1/dispatch, low-balance scope', () => {
  it.each(['sts-only', 'legacy-and-sts'])(
    'admits ai-gateway with the low-balance scope for kind low_balance (%s)',
    async mode => {
      const route = setup(mode);
      const res = await route.dispatch(
        await bearer({ ...GATEWAY, scope: LOW_BALANCE }),
        lowBalanceBody
      );

      expect(res.status).toBe(200);
      expect(mockDispatchInternalPushCore).toHaveBeenCalledOnce();
      expect(mockDispatchInternalPushCore.mock.calls[0]?.[0]).toEqual(lowBalanceBody);
      expect(route.writeDataPoint).toHaveBeenCalledOnce();
      expect(route.writeDataPoint.mock.calls[0]?.[0]).toMatchObject({
        blobs: ['notifications', 'dispatch', 'sts', 'ai-gateway'],
      });
    }
  );

  it.each(Object.entries(otherKindBodies))(
    'refuses kind %s with 403 before any side effect, writing no accepted data point',
    async (_kind, body) => {
      const route = setup('sts-only');
      const res = await route.dispatch(await bearer({ ...GATEWAY, scope: LOW_BALANCE }), body);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'insufficient_scope', scope: INTERNAL_CALL });
      expect(res.headers.get('www-authenticate')).toContain(`scope="${INTERNAL_CALL}"`);
      expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
      expect(route.getStub).not.toHaveBeenCalled();
      expect(route.writeDataPoint).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['the low-balance scope from web', { ...WEB, scope: LOW_BALANCE }],
    ['the internal.call scope from ai-gateway', { ...GATEWAY, scope: INTERNAL_CALL }],
    ['another audience', { ...GATEWAY, scope: LOW_BALANCE, aud: 'session-sync' }],
    ['an unknown scope', { ...GATEWAY, scope: 'notifications:other.call' }],
  ])('refuses %s', async (_name, claims) => {
    const route = setup('sts-only');
    const res = await route.dispatch(await bearer(claims), lowBalanceBody);

    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(res.status).toBeLessThan(500);
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('does not open the glanceable refresh route', async () => {
    const route = setup('sts-only');
    const res = await route.glanceableRefresh(await bearer({ ...GATEWAY, scope: LOW_BALANCE }));

    expect(res.status).toBe(403);
    expect(route.getStub).not.toHaveBeenCalled();
  });

  it('lists both scopes in the protected-resource metadata', async () => {
    const res = await setup('legacy-and-sts').metadata();
    expect(await res.json()).toMatchObject({ scopes_supported: [INTERNAL_CALL, LOW_BALANCE] });
  });
});

describe('POST /internal/v1/dispatch, web internal.call scope', () => {
  it.each([['low_balance', lowBalanceBody], ...Object.entries(otherKindBodies)])(
    'admits kind %s unchanged',
    async (_kind, body) => {
      const route = setup('sts-only');
      const res = await route.dispatch(await bearer({ ...WEB, scope: INTERNAL_CALL }), body);

      expect(res.status).toBe(200);
      expect(mockDispatchInternalPushCore).toHaveBeenCalledOnce();
    }
  );
});

describe('POST /internal/v1/dispatch, legacy-only', () => {
  it.each([undefined, '', 'legacy-only'])(
    'takes no STS path for a low-balance bearer (%j)',
    async mode => {
      const lowBalanceBearer = await bearer({ ...GATEWAY, scope: LOW_BALANCE });

      const refused = await setup(mode).dispatch(lowBalanceBearer, lowBalanceBody);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'Unauthorized' });

      const admitted = await setup(mode).dispatch(
        { 'X-Internal-Secret': SECRET },
        otherKindBodies.spend_alert
      );
      expect(admitted.status).toBe(200);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockDispatchInternalPushCore).toHaveBeenCalledOnce();
    }
  );
});
