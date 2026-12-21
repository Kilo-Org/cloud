import { createExecutionContext } from 'cloudflare:test';
import {
  UTS_ENDPOINTS,
  UTS_EXCHANGE_LIMITS,
  UTS_WORK_GRANT_DERIVE_PATH,
  UTS_WORK_GRANT_LINK_PATH,
  UTS_WORK_GRANT_LINK_SCOPE,
  UTS_WORK_GRANT_REVOKE_PATH,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import { newExchangeWindows } from '../../src/exchange/limits';
import { STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION } from '@kilocode/sts-contracts';
import {
  automationRuntimeLinkValidator,
  workGrantLinkValidator,
  type PrincipalMintBinding,
} from '../../src/workflow-grants/security-principal';
import {
  handleWorkSourceDerive,
  handleWorkSourceRevoke,
} from '../../src/workflow-grants/work-source';
import type { WorkSources } from '../../src/workflow-grants/work-source-store';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const grantId = 'c0bf70eb-a135-49c3-ab7b-d8ffb1475338';

afterEach(() => vi.restoreAllMocks());

it.each([
  {
    path: UTS_WORK_GRANT_DERIVE_PATH,
    handle: handleWorkSourceDerive,
    body: { target: `review-attempt:${grantId}`, scope: 'cloud-agent-next:review-session.start' },
    acceptedStatus: 200,
  },
  {
    path: UTS_WORK_GRANT_REVOKE_PATH,
    handle: handleWorkSourceRevoke,
    body: { target: `review-attempt:${grantId}` },
    acceptedStatus: 204,
  },
])('bounds $path before parsing the request', async ({ path, handle, body, acceptedStatus }) => {
  const deps = {
    config,
    callers: async () => ({ status: 'verified', workload: 'kilo-code-review-worker' }),
    store: {
      create: vi.fn(),
      findRoot: async () => ({ target: `review-installation:${grantId}`, org_id: null }),
      derive: async () => grantId,
      exchange: vi.fn(),
      revoke: async () => ({ outcome: 'revoked', feed_entries: [] }),
    },
    validateLink: async () => 'valid',
    validateWebRevocation: vi.fn(),
    publish: async () => 'published',
  } satisfies Parameters<typeof handleWorkSourceDerive>[1] &
    Parameters<typeof handleWorkSourceRevoke>[1];
  const send = (payload: string) =>
    handle(
      new Request(`${config.endpoints.issuer}${path}`, { method: 'POST', body: payload }),
      deps
    );
  const json = JSON.stringify({ grant_id: grantId, ...body });
  const atLimit = json.padEnd(4096, ' ');
  expect((await send(atLimit)).status).toBe(acceptedStatus);
  const rejected = await send(`${atLimit} `);
  expect(rejected.status).toBe(413);
  expect(await rejected.json()).toMatchObject({ error: 'invalid_request' });
  expect((await send('{')).status).toBe(400);
});

it.each([302, 307])(
  'refuses a %i callback without following it or retiring the grant',
  async status => {
    const fetchCallback = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(null, { status, headers: { Location: 'https://redirect.invalid/retirement' } })
      );
    const binding: PrincipalMintBinding = {
      mintTokens: async () => ({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            audience: 'web',
            scope: UTS_WORK_GRANT_LINK_SCOPE,
            token: 'test-service-token',
            jti: 'test-mint-id',
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
        ],
      }),
    };
    const revoke = vi.fn<WorkSources['revoke']>();
    const publish = vi.fn();
    const response = await handleWorkSourceRevoke(
      new Request(`${config.endpoints.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ grant_id: grantId, target: `installation:${grantId}` }),
      }),
      {
        config,
        callers: async () => ({ status: 'verified', workload: 'web' }),
        store: { create: vi.fn(), findRoot: vi.fn(), derive: vi.fn(), exchange: vi.fn(), revoke },
        validateWebRevocation: workGrantLinkValidator(binding, config, createExecutionContext(), {
          key: 'synthetic-uts-work-grant-test-broker-key',
          caller: 'uts',
          environment: config.environment,
        }),
        publish,
      }
    );

    expect(response.status).toBe(503);
    expect(fetchCallback).toHaveBeenCalledExactlyOnceWith(
      new URL(
        UTS_WORK_GRANT_LINK_PATH,
        resourceOriginOf(config.environment, 'kilo-api') ?? undefined
      ),
      expect.objectContaining({ method: 'POST', redirect: 'manual' })
    );
    expect(revoke).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  }
);

it('charges the per-grant derive budget before the store, Web or a provider is reached', async () => {
  const findRoot = vi.fn(async () => null);
  const validateLink = vi.fn(async () => 'valid' as const);
  const deps = {
    config,
    callers: async () => ({ status: 'verified' as const, workload: 'kilo-code-review-worker' }),
    store: { create: vi.fn(), findRoot, derive: vi.fn(), exchange: vi.fn(), revoke: vi.fn() },
    validateLink,
    windows: newExchangeWindows(),
  };
  const derive = (id: string) =>
    handleWorkSourceDerive(
      new Request(`${config.endpoints.issuer}${UTS_WORK_GRANT_DERIVE_PATH}`, {
        method: 'POST',
        body: JSON.stringify({
          grant_id: id,
          target: `review-attempt:${grantId}`,
          scope: 'cloud-agent-next:review-session.start',
        }),
      }),
      deps
    );
  const limit = UTS_EXCHANGE_LIMITS.subject;
  for (let attempt = 0; attempt < limit; attempt += 1) {
    expect((await derive(grantId)).status).toBe(400);
  }
  // The same root, spelled in capitals, is the same budget.
  const refused = await derive(grantId.toUpperCase());
  expect(refused.status).toBe(429);
  expect(refused.headers.get('Retry-After')).not.toBeNull();
  expect(findRoot).toHaveBeenCalledTimes(limit);
  expect(validateLink).not.toHaveBeenCalled();
  // Another root keeps its own budget.
  expect((await derive(crypto.randomUUID())).status).toBe(400);
});

const webhookSource = {
  scope: 'cloud-agent-next:webhook.personal.execute',
  subject: 'user-id',
  organizationId: null,
  grantId: '11111111-1111-4111-8111-111111111111',
  requestId: '22222222-2222-4222-8222-222222222222',
  target: 'user/user-id/trigger-id',
} as const;
const webhookSessionId = 'workspace_33333333-3333-4333-8333-333333333333';
const webhookBrokerProof = {
  key: 'synthetic-uts-work-grant-test-broker-key',
  caller: 'uts',
  environment: config.environment,
};

it('sends the STS runtime admission token to webhook-agent-ingest', async () => {
  const mintTokens = vi.fn<PrincipalMintBinding['mintTokens']>(async () => ({
    status: 'ok',
    tokens: [
      {
        status: 'issued',
        ...STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
        token: 'webhook-admission-token',
        jti: 'webhook-admission-mint',
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      },
    ],
  }));
  const authorizeDispatch = vi.fn(async () => true);
  const validate = automationRuntimeLinkValidator(
    { mintTokens },
    config,
    createExecutionContext(),
    { authorizeDispatch },
    webhookBrokerProof
  );

  await expect(validate(webhookSource, webhookSessionId, 'lease')).resolves.toBe('valid');
  expect(mintTokens).toHaveBeenCalledOnce();
  expect(JSON.stringify(mintTokens.mock.calls[0]?.[0])).toContain(
    STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION.scope
  );
  expect(authorizeDispatch).toHaveBeenCalledExactlyOnceWith(
    { source: webhookSource, cloudAgentSessionId: webhookSessionId, phase: 'lease' },
    'webhook-admission-token'
  );
});

it('reports unavailable without dispatching when the admission token cannot be minted', async () => {
  const authorizeDispatch = vi.fn(async () => true);
  const validate = automationRuntimeLinkValidator(
    { mintTokens: async () => ({ status: 'identity_rejected' }) },
    config,
    createExecutionContext(),
    { authorizeDispatch },
    webhookBrokerProof
  );

  await expect(validate(webhookSource, webhookSessionId, 'renew')).resolves.toBe('unavailable');
  expect(authorizeDispatch).not.toHaveBeenCalled();
});

it('dispatches without auth when no STS binding is configured', async () => {
  const authorizeDispatch = vi.fn(async () => false);
  const validate = automationRuntimeLinkValidator(
    undefined,
    config,
    createExecutionContext(),
    { authorizeDispatch },
    webhookBrokerProof
  );

  await expect(validate(webhookSource, webhookSessionId, 'lease')).resolves.toBe('invalid');
  expect(authorizeDispatch).toHaveBeenCalledExactlyOnceWith(
    { source: webhookSource, cloudAgentSessionId: webhookSessionId, phase: 'lease' },
    undefined
  );
});

const admissionTimeoutMs = 5_000;

async function settleOrPending<T>(promise: Promise<T>) {
  const settled = promise.then(value => ({ status: 'settled' as const, value }));
  // One microtask later, so an already-settled promise wins the race while a stalled one
  // still reports pending instead of hanging the test until its timeout.
  const pending = Promise.resolve().then(() => ({ status: 'pending' as const }));
  return Promise.race([settled, pending]);
}

it.each(['lease', 'renew'] as const)(
  'reports unavailable when webhook admission stalls during %s',
  async phase => {
    vi.useFakeTimers();
    try {
      const authorizeDispatch = vi.fn(() => new Promise<boolean>(() => {}));
      const validate = automationRuntimeLinkValidator(
        undefined,
        config,
        createExecutionContext(),
        { authorizeDispatch },
        webhookBrokerProof
      );

      const result = validate(webhookSource, webhookSessionId, phase);
      await vi.advanceTimersByTimeAsync(admissionTimeoutMs);

      await expect(settleOrPending(result)).resolves.toEqual({
        status: 'settled',
        value: 'unavailable',
      });
      expect(authorizeDispatch).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  }
);

it('handles a late admission rejection after the timeout without an unhandled rejection', async () => {
  vi.useFakeTimers();
  try {
    let rejectDispatch: (error: Error) => void = () => {};
    const authorizeDispatch = vi.fn(
      () =>
        new Promise<boolean>((_, reject) => {
          rejectDispatch = reject;
        })
    );
    const validate = automationRuntimeLinkValidator(
      undefined,
      config,
      createExecutionContext(),
      { authorizeDispatch },
      webhookBrokerProof
    );

    const result = validate(webhookSource, webhookSessionId, 'renew');
    await vi.advanceTimersByTimeAsync(admissionTimeoutMs);
    await expect(settleOrPending(result)).resolves.toEqual({
      status: 'settled',
      value: 'unavailable',
    });

    rejectDispatch(new Error('late downstream failure'));
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    vi.useRealTimers();
  }
});

it('clears the admission deadline after fast settlement and preserves rejection handling', async () => {
  vi.useFakeTimers();
  try {
    const resolvedValidate = automationRuntimeLinkValidator(
      undefined,
      config,
      createExecutionContext(),
      { authorizeDispatch: vi.fn(async () => true) },
      webhookBrokerProof
    );
    await expect(resolvedValidate(webhookSource, webhookSessionId, 'lease')).resolves.toBe('valid');
    expect(vi.getTimerCount()).toBe(0);

    const rejectedValidate = automationRuntimeLinkValidator(
      undefined,
      config,
      createExecutionContext(),
      {
        authorizeDispatch: vi.fn(async () => {
          throw new Error('downstream rejected');
        }),
      },
      webhookBrokerProof
    );
    await expect(rejectedValidate(webhookSource, webhookSessionId, 'renew')).resolves.toBe(
      'unavailable'
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
