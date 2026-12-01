import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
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
const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LOW_BALANCE_SCOPE = 'notifications:low-balance.dispatch';
const INTERNAL_CALL_SCOPE = 'notifications:internal.call';
const LEGACY_SECRET = 'legacy-internal-value';
const STS_MODE = {
  INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
  STS_ENVIRONMENT: 'production',
  STS_RESOURCE_ORIGIN: 'https://notifications.kiloapps.io',
};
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

async function send(
  serviceEnv: object,
  init: { body: unknown; credentials?: Record<string, string> }
) {
  const request = new Request(`https://notifications.kiloapps.io${DISPATCH_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...init.credentials },
    body: JSON.stringify(init.body),
  });
  const ctx = createExecutionContext();
  const response = await new NotificationsService(ctx, serviceEnv as never).fetch(request);
  const body: unknown = await response.json().catch(() => null);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body };
}

function stsEnv(vars: Record<string, string> = {}) {
  return { ...env, WORKER_ENV: 'development', ...STS_MODE, ...vars };
}

describe('POST /internal/v1/dispatch under STS', () => {
  it("admits the AI gateway's organization low-balance alert on its own scope", async () => {
    const result = await send(stsEnv(), {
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

  it('keeps the web app on notifications:internal.call for every dispatch kind', async () => {
    const web = stsEnv();
    const credentials = { authorization: `Bearer ${await bearer('web', INTERNAL_CALL_SCOPE)}` };

    expect(await send(web, { body: OTHER_KIND_BODY, credentials })).toMatchObject({ status: 200 });
    expect(await send(web, { body: LOW_BALANCE_BODY, credentials })).toMatchObject({ status: 200 });
    expect(dispatchCore).toHaveBeenCalledTimes(2);
  });

  it('refuses the low-balance scope any dispatch kind but low_balance', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await send(stsEnv(), {
      body: OTHER_KIND_BODY,
      credentials: { authorization: `Bearer ${await bearer('ai-gateway', LOW_BALANCE_SCOPE)}` },
    });

    expect(result).toEqual({
      status: 403,
      body: { error: 'insufficient_scope', scope: LOW_BALANCE_SCOPE },
    });
    expect(dispatchCore).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(call => String(call[0]))).toContain(
      JSON.stringify({
        event: 'notifications_dispatch_kind_refused',
        route: 'low_balance_dispatch',
        kind: 'agent_briefing',
      })
    );
  });

  it('refuses the low-balance scope to the web workload', async () => {
    const result = await send(stsEnv(), {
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
    const result = await send(stsEnv(), {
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
    const result = await send(stsEnv(), {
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

  it('keeps the legacy shared secret for both callers', async () => {
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(LEGACY_SECRET);

    expect(
      await send(stsEnv(), {
        body: LOW_BALANCE_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 200 });
    expect(
      await send(stsEnv(), {
        body: OTHER_KIND_BODY,
        credentials: { 'X-Internal-Secret': LEGACY_SECRET },
      })
    ).toMatchObject({ status: 200 });
    expect(dispatchCore).toHaveBeenCalledTimes(2);
  });

  it('advertises both dispatch scopes in the resource metadata', async () => {
    const request = new Request(`https://notifications.kiloapps.io${METADATA_PATH}`);
    const ctx = createExecutionContext();
    const response = await new NotificationsService(ctx, stsEnv() as never).fetch(request);
    const metadata: unknown = await response.json();
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(metadata).toMatchObject({
      resource: 'https://notifications.kiloapps.io/internal',
      scopes_supported: expect.arrayContaining([INTERNAL_CALL_SCOPE, LOW_BALANCE_SCOPE]),
    });
  });
});
