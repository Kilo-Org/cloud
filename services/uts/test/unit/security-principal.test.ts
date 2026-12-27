import { createExecutionContext } from 'cloudflare:test';
import {
  UTS_BOT_LINK_SCOPE,
  UTS_ENDPOINTS,
  UTS_EXCHANGE_LIMITS,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_SECURITY_PRINCIPAL_SCOPE,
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
  botRuntimeLinkValidator,
  securityPrincipalResolver,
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

const validationBrokerProof = {
  key: 'synthetic-uts-work-grant-test-broker-key',
  caller: 'uts',
  environment: config.environment,
};

const securityPrincipalInput = {
  org: grantId,
  target: `finding:${grantId}`,
  grant_id: grantId,
} as const;

const attemptHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const securityLinkInput = {
  grant_id: grantId,
  target: `finding:${grantId}:${attemptHash}`,
  scope: UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  root: `security-config:${grantId}`,
  org: grantId,
} as const;

const automationSource = {
  scope: UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  subject: 'user-id',
  organizationId: null,
  grantId: '11111111-1111-4111-8111-111111111111',
  rootGrantId: '22222222-2222-4222-8222-222222222222',
  target: `finding:${grantId}:${attemptHash}`,
} as const;

const botLinkInput = {
  grantId,
  subject: 'user-id',
  purpose: 'slack-bot',
  target: `installation:${grantId}`,
  organizationId: null,
} as const;

function logged(errors: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return errors.mock.calls.map(args => {
    expect(args).toHaveLength(1);
    const [line] = args;
    expect(typeof line).toBe('string');
    expect(line).not.toMatch(/[\r\n]/);
    return JSON.parse(line as string);
  });
}

function responseWithRejectedCancel(
  body: string,
  init: ResponseInit
): { response: Response; cancel: ReturnType<typeof vi.fn> } {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
    },
  });
  const response = new Response(stream, init);
  // A locked stream makes `getReader()` throw, so `fetchWithTimeout` returns the response
  // unchanged, and `body.cancel()` rejects directly for the production guard to handle.
  stream.getReader();
  const cancel = vi.spyOn(response.body!, 'cancel');
  return { response, cancel: cancel as unknown as ReturnType<typeof vi.fn> };
}

async function expectRejectedCancel(cancel: ReturnType<typeof vi.fn>): Promise<void> {
  expect(cancel).toHaveBeenCalled();
  for (const result of cancel.mock.results) {
    if (result.type !== 'return') throw new Error(`cancel did not return: ${result.type}`);
    await expect(result.value).rejects.toThrow();
  }
}

function webTokenBinding(scope: string, token = 'synthetic-web-token'): PrincipalMintBinding {
  return {
    mintTokens: async () => ({
      status: 'ok',
      tokens: [
        {
          status: 'issued',
          audience: 'web',
          scope,
          token,
          jti: 'synthetic-web-mint',
          expiresAt: Math.floor(Date.now() / 1000) + 600,
        },
      ],
    }),
  };
}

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

it('logs an unavailable security-principal binding once without its input', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const resolve = securityPrincipalResolver(
    undefined,
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(resolve(securityPrincipalInput)).resolves.toEqual({ status: 'unavailable' });

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    event: 'uts.workflow_grant.validation_failed',
    validator: 'security_principal',
    stage: 'unavailable',
    reason: 'no_binding',
  });
  expect(lines[0]?.elapsedMs).toEqual(expect.any(Number));
  expect(JSON.stringify(lines[0])).not.toContain(grantId);
});

it('logs a denied security-principal token with its stage and denied reason', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const resolve = securityPrincipalResolver(
    { mintTokens: async () => ({ status: 'identity_rejected' }) },
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(resolve(securityPrincipalInput)).resolves.toEqual({ status: 'unavailable' });

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'security_principal',
    stage: 'token',
    reason: 'token_denied',
    deniedReason: 'identity_rejected',
  });
});

it('logs a failed security-principal Web request as a bounded network category', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('sensitive network detail'));
  const resolve = securityPrincipalResolver(
    webTokenBinding(UTS_SECURITY_PRINCIPAL_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(resolve(securityPrincipalInput)).resolves.toEqual({ status: 'unavailable' });

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'security_principal',
    stage: 'request',
    reason: 'failed',
    error: 'network',
  });
  expect(JSON.stringify(lines[0])).not.toContain('sensitive network detail');
  expect(JSON.stringify(lines[0])).not.toContain('synthetic-web-token');
});

it('does not log expected security-principal 404 or work-grant-link 404 outcomes', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const cancels: ReturnType<typeof vi.fn>[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const { response, cancel } = responseWithRejectedCancel('missing', { status: 404 });
    cancels.push(cancel);
    return response;
  });

  const resolve = securityPrincipalResolver(
    webTokenBinding(UTS_SECURITY_PRINCIPAL_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );
  await expect(resolve(securityPrincipalInput)).resolves.toEqual({ status: 'not_found' });

  const validateLink = workGrantLinkValidator(
    webTokenBinding(UTS_WORK_GRANT_LINK_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );
  await expect(validateLink(securityLinkInput)).resolves.toBe('not_found');

  expect(errors.mock.calls).toEqual([]);
  expect(cancels).toHaveLength(2);
  for (const cancel of cancels) {
    expect(cancel).toHaveBeenCalledTimes(1);
    await expectRejectedCancel(cancel);
  }
});

it('logs an unexpected security-principal status once even when body cancellation rejects', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { response: failed, cancel } = responseWithRejectedCancel(
    '{"detail":"synthetic-body-detail"}',
    { status: 500 }
  );
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(failed);
  const resolve = securityPrincipalResolver(
    webTokenBinding(UTS_SECURITY_PRINCIPAL_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(resolve(securityPrincipalInput)).resolves.toEqual({ status: 'unavailable' });

  expect(cancel).toHaveBeenCalledTimes(2);
  await expectRejectedCancel(cancel);
  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'security_principal',
    stage: 'http',
    reason: 'not_ok',
    status: 500,
  });
  expect(JSON.stringify(lines[0])).not.toContain('synthetic-body-detail');
  expect(JSON.stringify(lines[0])).not.toContain('synthetic-web-token');
});

it.each([
  {
    name: 'invalid JSON',
    response: () => new Response('sensitive-not-json', { status: 200 }),
    error: 'invalid_json',
  },
  {
    name: 'invalid schema',
    response: () => Response.json({ subject: 123 }, { status: 200 }),
    error: 'invalid_schema',
  },
  {
    name: 'an oversized JSON response',
    response: () => Response.json({ subject: 'x'.repeat(64 * 1024) }, { status: 200 }),
    error: 'invalid_json',
  },
])('logs a security-principal response with $name', async ({ response, error }) => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(response());
  const resolve = securityPrincipalResolver(
    webTokenBinding(UTS_SECURITY_PRINCIPAL_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(resolve(securityPrincipalInput)).resolves.toEqual({ status: 'unavailable' });

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'security_principal',
    stage: 'response',
    reason: 'invalid',
    error,
  });
  expect(JSON.stringify(lines[0])).not.toContain('sensitive-not-json');
});

it('logs a bot-runtime-link schema failure with the validator name', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ valid: 'yes' }, { status: 200 }));
  const validateLink = botRuntimeLinkValidator(
    webTokenBinding(UTS_BOT_LINK_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(validateLink(botLinkInput)).resolves.toBe('unavailable');

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'bot_runtime_link',
    stage: 'response',
    reason: 'invalid',
    error: 'invalid_schema',
  });
});

it('accepts a bot-runtime-link response at the 64 KiB boundary', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const body = JSON.stringify({ valid: true }).padEnd(64 * 1024, ' ');
  expect(new TextEncoder().encode(body)).toHaveLength(64 * 1024);
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
  );
  const validateLink = botRuntimeLinkValidator(
    webTokenBinding(UTS_BOT_LINK_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(validateLink(botLinkInput)).resolves.toBe('valid');

  expect(errors).not.toHaveBeenCalled();
});

it('rejects a valid bot-runtime-link JSON response one byte over the limit', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const body = JSON.stringify({ valid: true }).padEnd(64 * 1024 + 1, ' ');
  expect(new TextEncoder().encode(body)).toHaveLength(64 * 1024 + 1);
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
  );
  const validateLink = botRuntimeLinkValidator(
    webTokenBinding(UTS_BOT_LINK_SCOPE),
    config,
    createExecutionContext(),
    validationBrokerProof
  );

  await expect(validateLink(botLinkInput)).resolves.toBe('unavailable');

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'bot_runtime_link',
    stage: 'response',
    reason: 'invalid',
    error: 'invalid_json',
  });
});

it('logs a missing webhook admission binding for automation runtime links', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const validate = automationRuntimeLinkValidator(
    undefined,
    config,
    createExecutionContext(),
    undefined,
    validationBrokerProof
  );

  await expect(validate(webhookSource, webhookSessionId, 'lease')).resolves.toBe('unavailable');

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'automation_runtime_link',
    stage: 'webhook',
    reason: 'no_binding',
  });
});

it('logs a failed webhook runtime admission token without dispatching', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const authorizeDispatch = vi.fn(async () => true);
  const validate = automationRuntimeLinkValidator(
    { mintTokens: async () => ({ status: 'identity_rejected' }) },
    config,
    createExecutionContext(),
    { authorizeDispatch },
    validationBrokerProof
  );

  await expect(validate(webhookSource, webhookSessionId, 'lease')).resolves.toBe('unavailable');
  expect(authorizeDispatch).not.toHaveBeenCalled();

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'automation_runtime_link',
    stage: 'token',
    reason: 'token_denied',
    deniedReason: 'identity_rejected',
  });
});

it('logs a thrown webhook dispatch failure without its message', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const validate = automationRuntimeLinkValidator(
    undefined,
    config,
    createExecutionContext(),
    {
      authorizeDispatch: vi.fn(async () => {
        throw new Error('sensitive dispatch detail');
      }),
    },
    validationBrokerProof
  );

  await expect(validate(webhookSource, webhookSessionId, 'renew')).resolves.toBe('unavailable');

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'automation_runtime_link',
    stage: 'webhook',
    reason: 'failed',
    error: 'threw',
  });
  expect(JSON.stringify(lines[0])).not.toContain('sensitive dispatch detail');
});

it('logs a timed-out webhook dispatch as a timeout category', async () => {
  vi.useFakeTimers();
  try {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const validate = automationRuntimeLinkValidator(
      undefined,
      config,
      createExecutionContext(),
      { authorizeDispatch: vi.fn(() => new Promise<boolean>(() => {})) },
      validationBrokerProof
    );

    const result = validate(webhookSource, webhookSessionId, 'lease');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(settleOrPending(result)).resolves.toEqual({
      status: 'settled',
      value: 'unavailable',
    });

    const lines = logged(errors);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      validator: 'automation_runtime_link',
      stage: 'webhook',
      reason: 'failed',
      error: 'timeout',
    });
  } finally {
    vi.useRealTimers();
  }
});

it('does not log expected automation 403 and does not duplicate logs when Web is unavailable', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const forbidden = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 403 }));
  const deny = automationRuntimeLinkValidator(
    webTokenBinding(UTS_WORK_GRANT_LINK_SCOPE),
    config,
    createExecutionContext(),
    undefined,
    validationBrokerProof
  );
  await expect(deny(automationSource, webhookSessionId, 'lease')).resolves.toBe('invalid');
  expect(errors.mock.calls).toEqual([]);

  forbidden.mockRestore();
  const unavailable = automationRuntimeLinkValidator(
    undefined,
    config,
    createExecutionContext(),
    undefined,
    validationBrokerProof
  );
  await expect(unavailable(automationSource, webhookSessionId, 'lease')).resolves.toBe(
    'unavailable'
  );
  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'automation_runtime_link',
    stage: 'unavailable',
    reason: 'no_binding',
  });
});

it('logs an unexpected 200 automation response as an HTTP failure', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
  const validate = automationRuntimeLinkValidator(
    webTokenBinding(UTS_WORK_GRANT_LINK_SCOPE),
    config,
    createExecutionContext(),
    undefined,
    validationBrokerProof
  );

  await expect(validate(automationSource, webhookSessionId, 'lease')).resolves.toBe('unavailable');

  const lines = logged(errors);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    validator: 'automation_runtime_link',
    stage: 'http',
    reason: 'not_ok',
    status: 200,
  });
});
