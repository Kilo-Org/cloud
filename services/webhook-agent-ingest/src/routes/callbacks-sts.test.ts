import {
  STS_ISSUERS,
  STS_SCOPE_REGISTRY,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  isRegisteredStsScope,
} from '@kilocode/sts-contracts';
import { timingSafeEqual } from '@kilocode/encryption';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '../../test/unit/sts-token-fixture';
import {
  CALLBACK_CAPABILITY_HEADER,
  hashCallbackCapability,
  issueCallbackCapability,
} from '../util/callback-capability';
import {
  EXECUTION_CALLBACK_STS,
  createExecutionCallbackStsCheck,
  executionCallbackStsCheck,
} from '../util/callback-sts';
import type * as CallbackStsModule from '../util/callback-sts';
import { logger } from '../util/logger';

vi.mock('cloudflare:workers', () => ({ waitUntil: vi.fn() }));

vi.mock('../util/do-retry', () => ({
  withDORetry: async <TStub, TResult>(
    getStub: () => TStub,
    operation: (stub: TStub) => Promise<TResult>
  ): Promise<TResult> => operation(getStub()),
}));

// The route runs the real check on the shared `STS_SCOPE_REGISTRY`; the wrapper only records calls,
// so a test can prove the legacy paths never reach it.
vi.mock('../util/callback-sts', async importOriginal => {
  const original = await importOriginal<typeof CallbackStsModule>();
  return { ...original, executionCallbackStsCheck: vi.fn(original.executionCallbackStsCheck) };
});

import { callbacks } from './callbacks';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
// Synthetic fixture value only.
const CALLBACK_SECRET = 'sts-route-callback-fixture-0123456789abcdef';
const NAMESPACE = 'user/user-1';
const TRIGGER_ID = 'trigger-1';
const REQUEST_ID = 'request-1';
const CLOUD_AGENT_SESSION_ID = 'cloud-agent-session-1';

const payload = {
  sessionId: 'session-1',
  cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
  executionId: 'execution-1',
  status: 'completed',
};

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  vi.clearAllMocks();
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

type StoredCapability = { hash: string; expiresAt: number };

/**
 * Trigger Durable Objects keyed by `namespace/trigger`, each holding request rows the way
 * TriggerDO does: the capability hash and expiry only, checked by `hasLiveCallbackCapability`.
 * The dispatched request gets a fresh capability; `capability` is the value Cloud Agent Next holds.
 */
async function harness(
  vars: Record<string, string | undefined>,
  options: { storedSessionId?: string; capabilityExpiresAt?: number } = {}
) {
  const issued = await issueCallbackCapability();
  const rows = new Map<string, StoredCapability>([
    [
      `${NAMESPACE}/${TRIGGER_ID}|${REQUEST_ID}`,
      { hash: issued.hash, expiresAt: options.capabilityExpiresAt ?? issued.expiresAt },
    ],
  ]);
  const secretGet = vi.fn(async () => CALLBACK_SECRET);
  const updateRequest = vi.fn(async (_requestId: string, _updates: unknown) => undefined);
  const hasLiveCallbackCapability = vi.fn();
  const stubFor = (doKey: string) => ({
    async settleExecutionCallback(requestId: string, claimedSessionId: string, updates: unknown) {
      if (claimedSessionId !== (options.storedSessionId ?? CLOUD_AGENT_SESSION_ID)) {
        return 'session-mismatch';
      }
      await updateRequest(requestId, updates);
      return 'settled';
    },
    hasLiveCallbackCapability: hasLiveCallbackCapability.mockImplementation(
      async (requestId: string, presentedHash: string) => {
        const row = rows.get(`${doKey}|${requestId}`);
        if (!row || row.expiresAt <= Date.now()) return false;
        return timingSafeEqual(presentedHash, row.hash);
      }
    ),
  });
  const env = {
    // The legacy check reads `CALLBACK_TOKEN_SECRET` from the source `ENVIRONMENT` fixes.
    ENVIRONMENT: 'development',
    CALLBACK_TOKEN_SECRET: { get: secretGet },
    TRIGGER_DO: { idFromName: vi.fn((name: string) => name), get: vi.fn(stubFor) },
    ...vars,
  } as unknown as Env;
  return {
    env,
    secretGet,
    updateRequest,
    hasLiveCallbackCapability,
    capability: issued.value,
    rows,
  };
}

function stsToken(overrides: Partial<Parameters<typeof serviceClaims>[0]> = {}) {
  return signToken(
    signer,
    serviceClaims({
      issuer: ISSUER,
      workload: 'cloud-agent-next',
      audience: EXECUTION_CALLBACK_STS.audience,
      scope: EXECUTION_CALLBACK_STS.scope,
      ...overrides,
    })
  );
}

function legacyToken() {
  return deriveCallbackToken({
    secret: CALLBACK_SECRET,
    scope: 'webhook-execution-callback',
    resourceParts: [NAMESPACE, TRIGGER_ID, REQUEST_ID],
  });
}

async function post(
  env: Env,
  credentials: { bearer?: string; callbackToken?: string; capability?: string },
  resource: { triggerId?: string; requestId?: string; props?: unknown } = {}
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-webhook-namespace': NAMESPACE,
    'x-webhook-trigger-id': resource.triggerId ?? TRIGGER_ID,
    'x-webhook-request-id': resource.requestId ?? REQUEST_ID,
  };
  if (credentials.bearer !== undefined) headers.Authorization = `Bearer ${credentials.bearer}`;
  if (credentials.callbackToken !== undefined) {
    headers['X-Callback-Token'] = credentials.callbackToken;
  }
  if (credentials.capability !== undefined) {
    headers[CALLBACK_CAPABILITY_HEADER] = credentials.capability;
  }
  const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: resource.props };
  return callbacks.request(
    '/execution',
    { method: 'POST', headers, body: JSON.stringify(payload) },
    env,
    ctx as unknown as ExecutionContext
  );
}

const STS_VARS = { STS_ENVIRONMENT: 'production' };

describe('execution callback credential accept mode', () => {
  it('defaults to legacy-only: the callback token works and the STS check never runs', async () => {
    const h = await harness({});
    // The legacy sender forwards every stored header, the capability included; legacy ignores it.
    const response = await post(h.env, {
      callbackToken: await legacyToken(),
      capability: h.capability,
    });
    expect(response.status).toBe(200);
    expect(h.updateRequest).toHaveBeenCalledOnce();
    expect(executionCallbackStsCheck).not.toHaveBeenCalled();
    expect(h.hasLiveCallbackCapability).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a valid STS token and capability under legacy-only', async () => {
    const h = await harness({ ...STS_VARS });
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(401);
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(executionCallbackStsCheck).not.toHaveBeenCalled();
  });

  it('refuses every callback for a value outside the closed set', async () => {
    const h = await harness({ EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'sts' });
    const response = await post(h.env, { callbackToken: await legacyToken() });
    expect(response.status).toBe(500);
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(h.secretGet).not.toHaveBeenCalled();
  });

  it('refuses every callback under disabled', async () => {
    const h = await harness({ EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'disabled' });
    expect((await post(h.env, { callbackToken: await legacyToken() })).status).toBe(401);
    expect((await post(h.env, { bearer: await stsToken(), capability: h.capability })).status).toBe(
      401
    );
    expect(h.updateRequest).not.toHaveBeenCalled();
  });
});

describe.each(['legacy-and-sts', 'sts-only'])('execution callback under %s', mode => {
  const vars = { ...STS_VARS, EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: mode };

  it('accepts a cloud-agent-next token with the live capability of the named request', async () => {
    const h = await harness(vars);
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(200);
    expect(h.updateRequest).toHaveBeenCalledWith(
      REQUEST_ID,
      expect.objectContaining({ process_status: 'success' })
    );
    expect(h.hasLiveCallbackCapability).toHaveBeenCalledWith(
      REQUEST_ID,
      await hashCallbackCapability(h.capability)
    );
    expect(h.secretGet).not.toHaveBeenCalled();
  });

  it('refuses a valid token without a capability', async () => {
    const h = await harness(vars);
    const response = await post(h.env, { bearer: await stsToken() });
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(h.secretGet).not.toHaveBeenCalled();
  });

  it.each([
    ['a malformed capability', 'not-a-capability'],
    ['a different well-formed capability', 'A'.repeat(43)],
  ])('refuses a valid token with %s', async (_name, capability) => {
    const h = await harness(vars);
    const response = await post(h.env, { bearer: await stsToken(), capability });
    expect(response.status).toBe(403);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('refuses the capability of one request presented for another request', async () => {
    const h = await harness(vars);
    const other = await issueCallbackCapability();
    h.rows.set(`${NAMESPACE}/${TRIGGER_ID}|request-2`, other);
    const response = await post(
      h.env,
      { bearer: await stsToken(), capability: h.capability },
      { requestId: 'request-2' }
    );
    expect(response.status).toBe(403);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('refuses the capability presented under another trigger with the same request id', async () => {
    const h = await harness(vars);
    const response = await post(
      h.env,
      { bearer: await stsToken(), capability: h.capability },
      { triggerId: 'trigger-2' }
    );
    expect(response.status).toBe(403);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('refuses an expired capability', async () => {
    const h = await harness(vars, { capabilityExpiresAt: Date.now() - 1 });
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(403);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('checks no capability before the STS token is valid', async () => {
    const h = await harness(vars);
    const response = await post(h.env, {
      bearer: await stsToken({ workload: 'web' }),
      capability: h.capability,
    });
    expect(response.status).toBe(403);
    expect(h.hasLiveCallbackCapability).not.toHaveBeenCalled();
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('keeps the session check: a valid token and capability for another session is refused', async () => {
    const h = await harness(vars, { storedSessionId: 'another-session' });
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(403);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['another workload', { workload: 'web' }, 403],
    ['an unregistered scope', { scope: 'webhook-agent-ingest:other.callback' }, 403],
    ['another audience', { audience: 'web', scope: 'web:bot-session.callback' }, 403],
    ['another environment', { environment: 'staging' }, 401],
    ['an expired token', { issuedAt: Math.floor(Date.now() / 1000) - 3600 }, 401],
  ] as const)('refuses %s with no fallback', async (_name, overrides, status) => {
    const h = await harness(vars);
    const response = await post(h.env, {
      bearer: await stsToken(overrides),
      capability: h.capability,
    });
    expect(response.status).toBe(status);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer /);
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(h.secretGet).not.toHaveBeenCalled();
  });

  it('refuses a malformed bearer with no fallback', async () => {
    const h = await harness(vars);
    const response = await post(h.env, { bearer: 'not-a-jwt', capability: h.capability });
    expect(response.status).toBe(401);
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(h.secretGet).not.toHaveBeenCalled();
  });

  it('refuses an STS token beside a callback token, even when both are valid', async () => {
    const h = await harness(vars);
    const response = await post(h.env, {
      bearer: await stsToken(),
      callbackToken: await legacyToken(),
      capability: h.capability,
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_request"');
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(h.secretGet).not.toHaveBeenCalled();
  });

  it('answers 500 without STS_ENVIRONMENT and updates nothing', async () => {
    const h = await harness({ EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: mode });
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(500);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('answers 500 for an environment without an origin and no explicit local issuer', async () => {
    // Staging has no deployment; only an explicit STS_ISSUER opens the loopback origin.
    const h = await harness({
      ...vars,
      STS_ENVIRONMENT: 'staging',
    });
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(500);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('answers 500 for an explicit local issuer in production', async () => {
    const h = await harness({ ...vars, STS_ISSUER: 'http://localhost:8825' });
    const response = await post(h.env, { bearer: await stsToken(), capability: h.capability });
    expect(response.status).toBe(500);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('never logs a bearer token, callback token, capability or capability hash', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    const info = vi.spyOn(logger, 'info');
    const h = await harness(vars);
    const bearer = await stsToken();
    const callbackToken = await legacyToken();
    const wrongCapability = 'B'.repeat(43);
    await post(h.env, { bearer: await stsToken({ workload: 'web' }), capability: h.capability });
    await post(h.env, { bearer, callbackToken, capability: h.capability });
    await post(h.env, { bearer, capability: wrongCapability });
    await post(h.env, { bearer, capability: h.capability });
    const logged = JSON.stringify([warn.mock.calls, error.mock.calls, info.mock.calls]);
    for (const value of [
      bearer,
      callbackToken,
      h.capability,
      wrongCapability,
      await hashCallbackCapability(h.capability),
      await hashCallbackCapability(wrongCapability),
    ]) {
      expect(logged).not.toContain(value);
    }
    expect(logged).not.toContain('Bearer');
  });
});

describe('the capability never admits on its own', () => {
  it.each(['legacy-and-sts', 'sts-only'])('refuses the capability alone under %s', async mode => {
    const h = await harness({ ...STS_VARS, EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: mode });
    const response = await post(h.env, { capability: h.capability });
    expect(response.status).toBe(401);
    expect(h.hasLiveCallbackCapability).not.toHaveBeenCalled();
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('refuses the capability as a bearer token', async () => {
    const h = await harness({ ...STS_VARS, EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'sts-only' });
    const response = await post(h.env, { bearer: h.capability, capability: h.capability });
    expect(response.status).toBe(401);
    expect(h.hasLiveCallbackCapability).not.toHaveBeenCalled();
    expect(h.updateRequest).not.toHaveBeenCalled();
  });
});

describe('legacy acceptance beside STS', () => {
  it('legacy-and-sts accepts the request-bound callback token without a bearer', async () => {
    const h = await harness({
      ...STS_VARS,
      EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    });
    const response = await post(h.env, {
      callbackToken: await legacyToken(),
      capability: h.capability,
    });
    expect(response.status).toBe(200);
    expect(h.updateRequest).toHaveBeenCalledOnce();
    expect(executionCallbackStsCheck).not.toHaveBeenCalled();
  });

  it('legacy-and-sts still binds the callback token to its webhook request', async () => {
    const h = await harness({
      ...STS_VARS,
      EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    });
    const otherRequestToken = await deriveCallbackToken({
      secret: CALLBACK_SECRET,
      scope: 'webhook-execution-callback',
      resourceParts: [NAMESPACE, TRIGGER_ID, 'request-2'],
    });
    expect((await post(h.env, { callbackToken: otherRequestToken })).status).toBe(401);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it('sts-only refuses the callback token and reads no secret', async () => {
    const h = await harness({ ...STS_VARS, EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'sts-only' });
    const response = await post(h.env, {
      callbackToken: await legacyToken(),
      capability: h.capability,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer /);
    expect(h.updateRequest).not.toHaveBeenCalled();
    expect(h.secretGet).not.toHaveBeenCalled();
  });
});

describe('execution callback through the service binding', () => {
  const caller = { caller: 'cloud-agent-next' };

  it.each(['legacy-and-binding', 'binding-only'])(
    'settles the right request under %s',
    async mode => {
      const h = await harness({ EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: mode });
      const res = await post(h.env, { capability: h.capability }, { props: caller });
      expect(res.status).toBe(200);
      expect(h.updateRequest).toHaveBeenCalledWith(
        REQUEST_ID,
        expect.objectContaining({ process_status: 'success' })
      );
      expect(h.secretGet).not.toHaveBeenCalled();
      expect(executionCallbackStsCheck).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, {}, { caller: 'web' }, { ...caller, extra: true }])(
    'refuses caller props %j before checking the capability',
    async props => {
      const h = await harness({ EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'binding-only' });
      const res = await post(h.env, { capability: h.capability }, { props });
      expect(res.status).toBe(401);
      expect(h.hasLiveCallbackCapability).not.toHaveBeenCalled();
      expect(h.updateRequest).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, 'invalid', 'expired'])(
    'refuses a %j capability with valid caller props',
    async capability => {
      const h = await harness(
        { EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'legacy-and-binding' },
        capability === 'expired' ? { capabilityExpiresAt: Date.now() } : {}
      );
      const res = await post(
        h.env,
        { capability: capability === 'expired' ? h.capability : capability },
        { props: caller }
      );
      expect(res.status).toBe(403);
      expect(h.updateRequest).not.toHaveBeenCalled();
    }
  );

  it('still refuses to settle a different session', async () => {
    const h = await harness(
      { EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: 'binding-only' },
      { storedSessionId: 'another-session' }
    );
    const res = await post(h.env, { capability: h.capability }, { props: caller });
    expect(res.status).toBe(403);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });

  it.each([undefined, 'legacy-and-binding'])('keeps the legacy callback under %j', async mode => {
    const h = await harness({ EXECUTION_CALLBACK_CREDENTIAL_ACCEPT: mode });
    const res = await post(h.env, { callbackToken: await legacyToken() });
    expect(res.status).toBe(200);
    expect(h.updateRequest).toHaveBeenCalledOnce();
    expect(h.hasLiveCallbackCapability).not.toHaveBeenCalled();
  });

  it('does not let valid caller props bypass legacy-only mode', async () => {
    const h = await harness({});
    expect((await post(h.env, { capability: h.capability }, { props: caller })).status).toBe(401);
    expect(h.updateRequest).not.toHaveBeenCalled();
  });
});

describe('execution callback STS check on the shared registry', () => {
  it('uses the registered scope constant and admits its token on the default registry', async () => {
    expect(EXECUTION_CALLBACK_STS).toBe(STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK);
    expect(
      isRegisteredStsScope(
        EXECUTION_CALLBACK_STS.audience,
        EXECUTION_CALLBACK_STS.scope,
        STS_SCOPE_REGISTRY
      )
    ).toBe(true);
    // A fresh check with no registry override: admission comes from the registry STS ships.
    const check = createExecutionCallbackStsCheck();
    const response = await check({
      env: STS_VARS,
      authorization: `Bearer ${await stsToken()}`,
      waitUntil: () => {},
    });
    expect(response).toBeNull();
  });
});
