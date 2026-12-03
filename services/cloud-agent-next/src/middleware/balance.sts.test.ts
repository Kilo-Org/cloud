import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_AUTH_OBSERVATION_EVENT,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  resetInternalAuthObservation,
} from '@kilocode/worker-utils/internal-auth-observation';
import { trpcServer } from '@hono/trpc-server';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateBalanceOnly } from '../balance-validation.js';
import type * as BalanceValidationModule from '../balance-validation.js';
import type { HonoContext } from '../hono-context.js';
import { internalCallerMiddleware } from '../internal-caller-auth.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
  type TokenOverrides,
} from '../internal-service-auth.test-fixture.js';
import { t } from '../router/auth.js';
import { requireCurrentSessionAccess } from '../session-access.js';
import { createTrpcContext } from '../trpc-context.js';
import type { Env } from '../types.js';
import { balanceMiddleware } from './balance.js';

vi.mock('../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidationModule>()),
  validateBalanceOnly: vi.fn(),
}));

vi.mock(import('../session-access.js'), async importOriginal => ({
  ...(await importOriginal()),
  requireCurrentSessionAccess: vi.fn(),
}));

const INITIATE = 'initiateFromKilocodeSessionV2';
const WEBHOOK = 'cloudflare-webhook-agent-ingest';
const SECRET = 'internal-api-secret';
const BYPASS = 'cloud-agent-next:balance.bypass';
const CLOUD_AGENT_SESSION_ID = 'workspace_12345678-1234-4234-8234-123456789abc';
const initiateSession = vi.fn(() => ({ executionId: 'fixture-execution' }));

const appRouter = t.router({
  start: t.procedure.mutation(() => ({ ok: true })),
  [INITIATE]: t.procedure.mutation(initiateSession),
});

let signer: TestSigner;
let otherSigner: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
  otherSigner = await testSigner();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(validateBalanceOnly).mockResolvedValue({
    success: false,
    status: 402,
    message: 'Insufficient credits',
  });
  vi.mocked(requireCurrentSessionAccess).mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: 'fixture-org',
  });
  stubKeySet(signer);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetInternalAuthObservation();
});

const bypassToken = (overrides: TokenOverrides = {}, by?: TestSigner) =>
  serviceToken(by ?? signer, { scope: BYPASS, ...overrides });

/**
 * authMiddleware's output: the verified user of the Bearer, or none for an unauthenticated call,
 * plus the Cloud Agent parent authority a delegated Bearer carries.
 */
function buildApp(authenticated: boolean, delegated = false) {
  const app = new Hono<HonoContext>();
  app.use('/trpc/*', internalCallerMiddleware);
  app.use('/trpc/*', async (c, next) => {
    if (authenticated) {
      c.set('userId', 'user-123');
      c.set('authToken', 'token-123');
    }
    if (delegated) {
      c.set('cloudAgentAuthority', {
        version: 1,
        ownerId: 'user-123',
        parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
        organizationId: null,
        authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
    }
    await next();
  });
  app.use('/trpc/*', balanceMiddleware);
  app.use(
    '/trpc/*',
    trpcServer({ router: appRouter, endpoint: '/trpc', createContext: createTrpcContext })
  );
  return app;
}
const app = buildApp(true);
const unauthenticatedApp = buildApp(false);
const delegatedApp = buildApp(true, true);

function start(
  headers: Record<string, string>,
  mode: string | undefined,
  target: Hono<HonoContext> = app,
  procedure = 'start',
  body: unknown = procedure.includes('?batch=1') ? { 0: {}, 1: {} } : {}
) {
  return target.fetch(
    new Request(`https://worker.test/trpc/${procedure}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-skip-balance-check': 'true', ...headers },
    }),
    {
      INTERNAL_API_SECRET: SECRET,
      INTERNAL_CREDENTIAL_ACCEPT: mode,
      INTERNAL_API_CALLER_ACCEPT: 'legacy-and-binding',
      STS_ENVIRONMENT: 'production',
    } as Env
  );
}

function postWebhookInitiate(headers: Record<string, string>, batch = false) {
  const input = { cloudAgentSessionId: CLOUD_AGENT_SESSION_ID };
  return start(
    { Authorization: 'Bearer token-123', ...headers },
    'legacy-and-sts',
    app,
    batch ? `${INITIATE}?batch=1` : INITIATE,
    batch ? { 0: input } : input
  );
}

/** The JSON lines a console method received, skipping any other output. */
function jsonLines(method: 'log' | 'warn'): Array<Record<string, unknown>> {
  return vi
    .mocked(console[method])
    .mock.calls.map(([line]) => String(line))
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line));
}

function refusalReasons(): unknown[] {
  return jsonLines('warn')
    .filter(line => line.event === 'cloud_agent_next_balance_bypass_refused')
    .map(line => line.reason);
}

describe('balanceMiddleware bypass under STS', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('keeps the legacy refusal when unset, even with a valid bypass token', async () => {
    const response = await start(
      { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
      undefined
    );
    expect(response.status).toBe(400);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('skips the balance check for a valid bypass token of web or code-review', async () => {
    vi.spyOn(console, 'log');
    for (const workload of ['web', 'kilo-code-review-worker']) {
      const response = await start(
        { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({ workload }) },
        'legacy-and-sts'
      );
      expect(response.status).toBe(200);
    }
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    const observed = jsonLines('log')
      .filter(line => line.event === INTERNAL_AUTH_OBSERVATION_EVENT)
      .map(({ route, auth, caller }) => ({ route, auth, caller }));
    expect(observed).toEqual([
      { route: 'balance_bypass', auth: 'sts', caller: 'web' },
      { route: 'balance_bypass', auth: 'sts', caller: 'kilo-code-review-worker' },
    ]);
  });

  it('keeps the legacy bypass in legacy-and-sts when only the shared secret is sent', async () => {
    const response = await start({ 'x-internal-api-key': SECRET }, 'legacy-and-sts');
    expect(response.status).toBe(200);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('runs the normal balance check when a mixed shared secret rides with the bypass token', async () => {
    const response = await start(
      { 'x-internal-api-key': SECRET, [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
      'legacy-and-sts'
    );
    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledOnce();
    expect(refusalReasons()).toEqual(['mixed_credentials']);
  });

  it('runs the normal balance check for a missing or invalid bypass token', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ 'x-internal-api-key': SECRET }, 'missing_bypass_credential'],
      [{ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({}, otherSigner) }, 'signature'],
      [
        {
          [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({
            scope: 'cloud-agent-next:session.prepare',
          }),
        },
        'scope_mismatch',
      ],
      [
        { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({ workload: 'ai-gateway' }) },
        'workload_not_allowed',
      ],
      [
        {
          [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({
            aud: 'o11y',
            scope: 'o11y:alerting.read',
          }),
        },
        'audience',
      ],
    ];
    for (const [headers] of cases) {
      const response = await start(headers, 'sts-only');
      expect(response.status).toBe(402);
    }
    expect(validateBalanceOnly).toHaveBeenCalledTimes(cases.length);
    expect(refusalReasons()).toEqual(cases.map(([, reason]) => reason));
  });

  it('admits webhook balance bypass only for a single authenticated initiate', async () => {
    const headers = {
      [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({ workload: WEBHOOK }),
    };
    expect((await start(headers, 'legacy-and-sts', app, INITIATE)).status).toBe(200);
    expect((await start(headers, 'legacy-and-sts', unauthenticatedApp, INITIATE)).status).toBe(401);
    expect((await start(headers, 'legacy-and-sts')).status).toBe(402);
    expect((await start(headers, 'legacy-and-sts', app, `start,${INITIATE}?batch=1`)).status).toBe(
      402
    );
    expect(validateBalanceOnly).toHaveBeenCalledTimes(2);
    expect(refusalReasons()).toEqual([
      'missing_user_context',
      'workload_not_allowed',
      'workload_not_allowed',
    ]);
  });

  it('refuses one-call batch bypass but admits the unbatched webhook initiate', async () => {
    const headers = {
      [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({ workload: WEBHOOK }),
    };

    const batched = await postWebhookInitiate(headers, true);
    expect(batched.status).toBe(402);
    expect(await batched.json()).toMatchObject({ error: { message: 'Insufficient credits' } });
    expect(refusalReasons()).toEqual(['workload_not_allowed']);
    expect(validateBalanceOnly).toHaveBeenCalledExactlyOnceWith(
      'token-123',
      'fixture-org',
      expect.any(Object),
      undefined
    );
    expect(initiateSession).not.toHaveBeenCalled();

    const unbatched = await postWebhookInitiate(headers);
    expect(unbatched.status).toBe(200);
    expect(await unbatched.json()).toMatchObject({
      result: { data: { executionId: 'fixture-execution' } },
    });
    expect(validateBalanceOnly).toHaveBeenCalledOnce();
    expect(initiateSession).toHaveBeenCalledOnce();
  });

  it('does not initiate when webhook bypass includes a legacy key and balance fails', async () => {
    const response = await postWebhookInitiate({
      [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({ workload: WEBHOOK }),
      'x-internal-api-key': SECRET,
    });

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: { message: 'Insufficient credits' } });
    expect(refusalReasons()).toEqual(['mixed_credentials']);
    expect(validateBalanceOnly).toHaveBeenCalledExactlyOnceWith(
      'token-123',
      'fixture-org',
      expect.any(Object),
      undefined
    );
    expect(initiateSession).not.toHaveBeenCalled();
  });

  it('refuses a webhook prepare token in the initiate bypass header', async () => {
    const response = await start(
      {
        [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({
          workload: WEBHOOK,
          scope: 'cloud-agent-next:session.prepare',
        }),
      },
      'legacy-and-sts',
      app,
      INITIATE
    );
    expect(response.status).toBe(400);
    expect(refusalReasons()).toEqual(['scope_mismatch']);
  });

  it('never downgrades a present action token to the user-only rule', async () => {
    for (const action of [await bypassToken(), await bypassToken({}, otherSigner)]) {
      const response = await start(
        {
          [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: action,
          [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken(),
        },
        'sts-only'
      );
      expect(response.status).toBe(402);
    }
    expect(refusalReasons()).toEqual([
      'unverified_action_credential',
      'unverified_action_credential',
    ]);
  });

  it('admits no no-action bypass for a delegated Cloud Agent authority bearer', async () => {
    const response = await start(
      { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
      'legacy-and-sts',
      delegatedApp
    );
    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledOnce();
    expect(refusalReasons()).toEqual(['delegated_authority']);
  });

  it('admits no bypass for an unauthenticated request carrying only a bypass token', async () => {
    const response = await start(
      { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
      'legacy-and-sts',
      unauthenticatedApp
    );
    expect(response.status).toBe(401);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(refusalReasons()).toEqual(['missing_user_context']);
  });

  it('logs the verified user and workload on an admitted bypass, never the token', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const credential = await bypassToken();
    await start({ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: credential }, 'sts-only');
    expect(jsonLines('log')).toContainEqual({
      event: 'cloud_agent_next_balance_bypass_admitted',
      site: 'balance',
      subject: 'user-123',
      workload: 'web',
    });
    expect(log.mock.calls.join('\n')).not.toContain(credential.slice(7));
  });

  it('lets one bypass token cover every balance call of a batch, as the shared secret does', async () => {
    const response = await app.fetch(
      new Request('https://worker.test/trpc/start,start?batch=1', {
        method: 'POST',
        body: JSON.stringify({ 0: {}, 1: {} }),
        headers: {
          'content-type': 'application/json',
          'x-skip-balance-check': 'true',
          [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken(),
        },
      }),
      {
        INTERNAL_API_SECRET: SECRET,
        INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
        STS_ENVIRONMENT: 'production',
      } as Env
    );
    expect(response.status).toBe(200);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });
});
