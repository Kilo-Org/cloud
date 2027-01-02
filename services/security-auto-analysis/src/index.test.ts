import {
  createSecurityAgentCommand,
  markSecurityAgentCommandQueueAdmissionFailed,
} from '@kilocode/db';
import type * as DbModule from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { STS_ISSUERS, STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import {
  APPLY_AUTO_REMEDIATION_ROUTE_PATH,
  APPLY_AUTO_REMEDIATION_SCHEMA_VERSION,
  ApplyAutoRemediationCommandSchema,
  CancelRemediationRequestSchema,
  MANUAL_REMEDIATION_START_ROUTE_PATH,
  MANUAL_REMEDIATION_START_SCHEMA_VERSION,
  ManualRemediationStartRequestSchema,
  REMEDIATION_CANCEL_ROUTE_PATH,
  REMEDIATION_CANCEL_SCHEMA_VERSION,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RemediationModule from './remediation.js';
import { startManualRemediation } from './remediation.js';
import { dispatchDueOwners } from './dispatcher.js';
import worker from './index.js';
import { serviceClaims, signToken, testSigner, type TestSigner } from './sts-token.test-fixture';

vi.mock('@kilocode/db', async importOriginal => {
  const { SECURITY_COMMAND_FAILURE_RESULT_CODE } = await importOriginal<typeof DbModule>();
  return {
    createSecurityAgentCommand: vi.fn(),
    markSecurityAgentCommandQueueAdmissionFailed: vi.fn(),
    SECURITY_COMMAND_FAILURE_RESULT_CODE,
  };
});
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./dispatcher.js', () => ({ dispatchDueOwners: vi.fn() }));
vi.mock('./remediation.js', async importOriginal => ({
  ...(await importOriginal<typeof RemediationModule>()),
  startManualRemediation: vi.fn(),
}));

const ORIGIN = 'https://security-auto-analysis.kilosessions.ai';
const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const { audience, scope } = STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL;
const CONTROL_ENV = {
  ENVIRONMENT: 'development',
  INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
  STS_ENVIRONMENT: 'production',
  STS_RESOURCE_ORIGIN: ORIGIN,
} as unknown as CloudflareEnv;
let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

async function controlHeaders(overrides: Record<string, unknown> = {}, workload = 'web') {
  const token = await signToken(signer, {
    ...serviceClaims({ issuer: ISSUER, workload, audience, scope }),
    ...overrides,
  });
  return { authorization: `Bearer ${token}` };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(dispatchDueOwners).mockResolvedValue({
    dispatchId: 'dispatch-123',
    discoveredOwners: 0,
    enqueuedMessages: 0,
    discoveredRemediationAttempts: 0,
    enqueuedRemediationMessages: 0,
  });
  vi.mocked(createSecurityAgentCommand).mockResolvedValue({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  } as never);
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
});

const CALLBACK_SECRET = 'callback-token-secret';
const FINDING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_FINDING_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const REMEDIATION_ATTEMPT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ATTEMPT_TOKEN = 'attempt-token-123';

describe('shared remediation wire contracts', () => {
  it('pins the worker routes and schema versions to the wire contract', () => {
    expect({
      start: [MANUAL_REMEDIATION_START_ROUTE_PATH, MANUAL_REMEDIATION_START_SCHEMA_VERSION],
      cancel: [REMEDIATION_CANCEL_ROUTE_PATH, REMEDIATION_CANCEL_SCHEMA_VERSION],
      apply: [APPLY_AUTO_REMEDIATION_ROUTE_PATH, APPLY_AUTO_REMEDIATION_SCHEMA_VERSION],
    }).toEqual({
      start: ['/internal/remediation/start', 1],
      cancel: ['/internal/remediation/cancel', 1],
      apply: ['/internal/apply-auto-remediation', 1],
    });
  });

  it('requires exactly one owner identifier for every remediation request', () => {
    const requests = [
      ManualRemediationStartRequestSchema,
      CancelRemediationRequestSchema,
      ApplyAutoRemediationCommandSchema,
    ];
    const idFields = [
      { findingId: FINDING_ID },
      { attemptId: REMEDIATION_ATTEMPT_ID },
      { commandId: FINDING_ID },
    ];
    for (const [index, schema] of requests.entries()) {
      const base = {
        schemaVersion: 1,
        ...idFields[index],
        actorUserId: 'user-123',
      };
      expect(schema.safeParse({ ...base, owner: { userId: 'user-123' } }).success).toBe(true);
      expect(
        schema.safeParse({
          ...base,
          owner: {
            organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          },
        }).success
      ).toBe(true);
      expect(schema.safeParse({ ...base, owner: {} }).success).toBe(false);
      expect(
        schema.safeParse({
          ...base,
          owner: {
            organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            userId: 'user-123',
          },
        }).success
      ).toBe(false);
    }
  });
});

function callbackRequest(headers: Record<string, string> = {}): Request {
  return new Request(
    `https://example.test/internal/security-analysis-callback/${FINDING_ID}?attempt=${ATTEMPT_TOKEN}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        sessionId: 'session-123',
        cloudAgentSessionId: 'agent-123',
        executionId: 'exec-123',
        status: 'completed',
        lastAssistantMessageText: '# Completed',
      }),
    }
  );
}

async function callbackTokenFor(
  findingId = FINDING_ID,
  attemptToken = ATTEMPT_TOKEN
): Promise<string> {
  return deriveCallbackToken({
    secret: CALLBACK_SECRET,
    scope: 'security-analysis-callback',
    resourceParts: [findingId, attemptToken],
  });
}

async function remediationCallbackTokenFor(
  attemptId = REMEDIATION_ATTEMPT_ID,
  attemptToken = ATTEMPT_TOKEN
): Promise<string> {
  return deriveCallbackToken({
    secret: CALLBACK_SECRET,
    scope: 'security-remediation-callback',
    resourceParts: [attemptId, attemptToken],
  });
}

function manualRemediationRequest(headers: Record<string, string>): Request {
  return new Request('https://example.test/internal/remediation/start', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      schemaVersion: 1,
      findingId: FINDING_ID,
      owner: { userId: 'user-123' },
      actorUserId: 'user-123',
    }),
  });
}

describe('scheduled dispatcher', () => {
  it('emits a canonical success event with dispatch counters and schedule metadata', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(dispatchDueOwners).mockResolvedValueOnce({
      dispatchId: 'dispatch-123',
      discoveredOwners: 2,
      enqueuedMessages: 2,
      discoveredRemediationAttempts: 3,
      enqueuedRemediationMessages: 3,
    });

    const executionCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    await expect(
      worker.scheduled(
        { cron: '* * * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
        { ENVIRONMENT: 'development' } as CloudflareEnv,
        executionCtx
      )
    ).resolves.toBeUndefined();
    const dispatchId = vi.mocked(dispatchDueOwners).mock.calls[0]?.[1];
    expect(dispatchDueOwners).toHaveBeenCalledWith(
      expect.objectContaining({ ENVIRONMENT: 'development' }),
      dispatchId,
      executionCtx
    );
    expect(
      JSON.parse(
        info.mock.calls.find(
          ([message]) => typeof message === 'string' && message.includes('scheduled_job.completed')
        )?.[0] ?? '{}'
      )
    ).toMatchObject({
      event_name: 'scheduled_job.completed',
      job_name: 'security_auto_analysis.dispatch',
      run_id: dispatchId,
      dispatch_id: dispatchId,
      outcome: 'succeeded',
      environment: 'development',
      schedule: '* * * * *',
      scheduled_time: 1_700_000_000_000,
      discovered_owner_count: 2,
      enqueued_owner_message_count: 2,
      discovered_remediation_attempt_count: 3,
      enqueued_remediation_message_count: 3,
    });
  });

  it('emits a canonical failure event before rethrowing', async () => {
    const dispatcherError = new Error('dispatcher failed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(dispatchDueOwners).mockRejectedValueOnce(dispatcherError);

    await expect(
      worker.scheduled(
        { cron: '* * * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
        { ENVIRONMENT: 'production' } as CloudflareEnv
      )
    ).rejects.toBe(dispatcherError);
    const dispatchId = vi.mocked(dispatchDueOwners).mock.calls[0]?.[1];
    expect(
      JSON.parse(
        error.mock.calls.find(
          ([message]) => typeof message === 'string' && message.includes('scheduled_job.completed')
        )?.[0] ?? '{}'
      )
    ).toMatchObject({
      event_name: 'scheduled_job.completed',
      job_name: 'security_auto_analysis.dispatch',
      run_id: dispatchId,
      dispatch_id: dispatchId,
      outcome: 'failed',
      environment: 'production',
      schedule: '* * * * *',
      scheduled_time: 1_700_000_000_000,
      exception_name: 'Error',
    });
  });
});

describe('manual remediation ingress', () => {
  it('returns HTTP 409 with analysis_required for a policy rejection', async () => {
    vi.mocked(startManualRemediation).mockResolvedValue({
      admitted: false,
      reason: 'analysis_required',
    });

    const response = await worker.fetch(
      manualRemediationRequest(await controlHeaders()),
      CONTROL_ENV
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      success: false,
      accepted: false,
      admitted: false,
      reason: 'analysis_required',
    });
  });

  it('returns HTTP 404 when the finding no longer exists', async () => {
    vi.mocked(startManualRemediation).mockResolvedValue({
      admitted: false,
      reason: 'finding_not_found',
    });

    const response = await worker.fetch(
      manualRemediationRequest(await controlHeaders()),
      CONTROL_ENV
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      admitted: false,
      reason: 'finding_not_found',
    });
  });

  it('returns HTTP 202 with attempt correlation after accepted admission', async () => {
    vi.mocked(startManualRemediation).mockResolvedValue({
      admitted: true,
      remediationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      attemptId: REMEDIATION_ATTEMPT_ID,
      attemptNumber: 1,
    });

    const response = await worker.fetch(
      manualRemediationRequest(await controlHeaders()),
      CONTROL_ENV
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      success: true,
      accepted: true,
      admitted: true,
      remediationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      attemptId: REMEDIATION_ATTEMPT_ID,
      attemptNumber: 1,
    });
  });
});

describe('internal web credentials', () => {
  beforeEach(() => {
    vi.mocked(startManualRemediation).mockResolvedValue({
      admitted: true,
      remediationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      attemptId: REMEDIATION_ATTEMPT_ID,
      attemptNumber: 1,
    });
  });

  it('refuses the former shared credential without admitting a command', async () => {
    const response = await worker.fetch(
      manualRemediationRequest({ 'x-internal-api-key': 'worker-secret' }),
      CONTROL_ENV
    );

    expect(response.status).toBe(401);
    expect(startManualRemediation).not.toHaveBeenCalled();
  });

  it('admits a scoped web STS token without reading the shared secret', async () => {
    const binding = CONTROL_ENV.INTERNAL_API_SECRET;
    if (binding === undefined) throw new Error('INTERNAL_API_SECRET fixture is missing');
    const readSecret = vi.spyOn(binding, 'get');
    const response = await worker.fetch(
      manualRemediationRequest(await controlHeaders()),
      CONTROL_ENV
    );

    expect(response.status).toBe(202);
    expect(startManualRemediation).toHaveBeenCalledOnce();
    expect(readSecret).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<Record<string, string>>]>([
    [
      'another scope',
      async () => controlHeaders({ scope: 'security-auto-analysis:internal.read' }),
    ],
    ['a workload other than web', async () => controlHeaders({}, 'ai-gateway')],
  ])('refuses %s with no admission side effect', async (_label, make) => {
    const response = await worker.fetch(manualRemediationRequest(await make()), CONTROL_ENV);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'insufficient_scope' });
    expect(startManualRemediation).not.toHaveBeenCalled();
  });

  it('serves the protected-resource metadata with static values only', async () => {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource`),
      CONTROL_ENV
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'authorization_servers',
      'bearer_methods_supported',
      'resource',
      'scopes_supported',
    ]);
    expect(body).toMatchObject({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [scope],
    });
    expect(JSON.stringify(body)).not.toContain('worker-secret');
  });
});

describe('security analysis callback ingress', () => {
  it('does not admit an HTTP HMAC or caller props in production', async () => {
    const get = vi.fn(async () => CALLBACK_SECRET);
    const response = await worker.fetch(
      callbackRequest({ 'X-Callback-Token': await callbackTokenFor() }),
      {
        CALLBACK_TOKEN_SECRET: { get },
        ENVIRONMENT: 'production',
      } as unknown as CloudflareEnv,
      { props: { caller: 'cloud-agent-next' } } as unknown as ExecutionContext
    );
    expect(response.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects production callbacks without an attempt token before reading the callback secret', async () => {
    const get = vi.fn(async () => CALLBACK_SECRET);
    const response = await worker.fetch(
      new Request(`https://example.test/internal/security-analysis-callback/${FINDING_ID}`, {
        method: 'POST',
      }),
      {
        CALLBACK_TOKEN_SECRET: { get },
        ENVIRONMENT: 'production',
      } as unknown as CloudflareEnv
    );
    expect(response.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects callback traffic without a scoped callback token', async () => {
    const response = await worker.fetch(callbackRequest(), {
      ENVIRONMENT: 'development',
      CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
    } as unknown as CloudflareEnv);

    expect(response.status).toBe(401);
  });

  it('rejects callback traffic with the raw internal secret alone', async () => {
    const response = await worker.fetch(callbackRequest({ 'X-Internal-Secret': 'worker-secret' }), {
      ENVIRONMENT: 'development',
      CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
      INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
    } as unknown as CloudflareEnv);

    expect(response.status).toBe(401);
  });

  it('rejects callback traffic with a callback token scoped to another finding', async () => {
    const response = await worker.fetch(
      callbackRequest({ 'X-Callback-Token': await callbackTokenFor(OTHER_FINDING_ID) }),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(401);
  });

  it('rejects callbacks without an attempt token before reading the callback secret', async () => {
    const get = vi.fn(async () => CALLBACK_SECRET);
    const response = await worker.fetch(
      new Request(`https://example.test/internal/security-analysis-callback/${FINDING_ID}`, {
        method: 'POST',
      }),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Missing callback attempt token',
    });
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects callbacks with invalid payloads using the route-specific error', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const response = await worker.fetch(
      new Request(
        `https://example.test/internal/security-analysis-callback/${FINDING_ID}?attempt=${ATTEMPT_TOKEN}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Callback-Token': await callbackTokenFor(),
          },
          body: JSON.stringify({ status: 'not-a-real-status' }),
        }
      ),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
        CALLBACK_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<unknown>[]) => {
            queued.push([...batch]);
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; issues: unknown[] };
    expect(body.error).toBe('Invalid callback payload');
    expect(body.issues.length).toBeGreaterThan(0);
    expect(queued).toHaveLength(0);
  });

  it('accepts authenticated callbacks by enqueuing durable Worker finalization', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const response = await worker.fetch(
      callbackRequest({ 'X-Callback-Token': await callbackTokenFor() }),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
        CALLBACK_QUEUE: {
          sendBatch: async (batch: Iterable<MessageSendRequest<unknown>>) => {
            queued.push([...batch]);
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(202);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.[0]?.body).toMatchObject({
      findingId: FINDING_ID,
      attemptToken: ATTEMPT_TOKEN,
      payload: { status: 'completed' },
    });
  });

  it('accepts authenticated failed callbacks for durable Worker terminalization', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const request = new Request(
      `https://example.test/internal/security-analysis-callback/${FINDING_ID}?attempt=${ATTEMPT_TOKEN}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Callback-Token': await callbackTokenFor(),
        },
        body: JSON.stringify({
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          status: 'failed',
          errorMessage: 'sandbox failed',
        }),
      }
    );
    const response = await worker.fetch(request, {
      ENVIRONMENT: 'development',
      CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
      CALLBACK_QUEUE: {
        sendBatch: async (batch: Iterable<MessageSendRequest<unknown>>) => {
          queued.push([...batch]);
        },
      },
    } as unknown as CloudflareEnv);

    expect(response.status).toBe(202);
    expect(queued[0]?.[0]?.body).toMatchObject({
      findingId: FINDING_ID,
      attemptToken: ATTEMPT_TOKEN,
      payload: { status: 'failed', errorMessage: 'sandbox failed' },
    });
  });

  it('rejects manual analysis commands while Worker command routing is paused', async () => {
    const response = await worker.fetch(
      new Request('https://example.test/internal/manual-analysis-start', {
        method: 'POST',
      }),
      { MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED: 'false' } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(503);
  });

  it('compensates the accepted command when manual analysis queue admission fails', async () => {
    await expect(
      worker.fetch(
        new Request('https://example.test/internal/manual-analysis-start', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(await controlHeaders()),
          },
          body: JSON.stringify({
            schemaVersion: 1,
            findingId: FINDING_ID,
            owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
            actorUserId: 'user-123',
          }),
        }),
        {
          ...CONTROL_ENV,
          HYPERDRIVE: { connectionString: 'postgres://worker' },
          MANUAL_ANALYSIS_QUEUE: {
            sendBatch: async () => {
              throw new Error('queue unavailable');
            },
          },
        } as unknown as CloudflareEnv
      )
    ).rejects.toThrow('queue unavailable');
    expect(markSecurityAgentCommandQueueAdmissionFailed).toHaveBeenCalledWith(
      {},
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      'Queue admission failed'
    );
  });

  it('accepts manual analysis commands by enqueuing Worker-owned orchestration', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const response = await worker.fetch(
      new Request('https://example.test/internal/manual-analysis-start', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(await controlHeaders()),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          findingId: FINDING_ID,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actorUserId: 'user-123',
          requestedModels: { analysisModel: 'analysis/model' },
          retrySandboxOnly: true,
        }),
      }),
      {
        ...CONTROL_ENV,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        MANUAL_ANALYSIS_QUEUE: {
          sendBatch: async (batch: Iterable<MessageSendRequest<unknown>>) => {
            queued.push([...batch]);
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      accepted: true,
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    expect(queued[0]?.[0]?.body).toMatchObject({
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      findingId: FINDING_ID,
      actorUserId: 'user-123',
      retrySandboxOnly: true,
    });
    expect(createSecurityAgentCommand).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        commandType: 'start_analysis',
        findingId: FINDING_ID,
        resultMetadata: { actorUserId: 'user-123' },
      })
    );
  });

  it('accepts apply auto-remediation commands by enqueuing command orchestration', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const commandId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const response = await worker.fetch(
      new Request('https://example.test/internal/apply-auto-remediation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(await controlHeaders()),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          commandId,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actorUserId: 'user-123',
        }),
      }),
      {
        ...CONTROL_ENV,
        REMEDIATION_COMMAND_QUEUE: {
          sendBatch: async (batch: Iterable<MessageSendRequest<unknown>>) => {
            queued.push([...batch]);
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      accepted: true,
      commandId,
    });
    expect(queued[0]?.[0]?.body).toMatchObject({
      commandId,
      actorUserId: 'user-123',
    });
  });

  it('rejects remediation callbacks without an attempt token', async () => {
    const response = await worker.fetch(
      new Request(
        `https://example.test/internal/security-remediation-callback/${REMEDIATION_ATTEMPT_ID}`,
        { method: 'POST' }
      ),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Missing callback attempt token',
    });
  });

  it('rejects remediation callbacks with invalid payloads using the route-specific message', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const response = await worker.fetch(
      new Request(
        `https://example.test/internal/security-remediation-callback/${REMEDIATION_ATTEMPT_ID}?attempt=${ATTEMPT_TOKEN}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Callback-Token': await remediationCallbackTokenFor(),
          },
          body: JSON.stringify({ status: 'not-a-real-status' }),
        }
      ),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
        REMEDIATION_CALLBACK_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<unknown>[]) => {
            queued.push([...batch]);
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; issues: unknown[] };
    expect(body.error).toBe('Invalid remediation callback payload');
    expect(body.issues.length).toBeGreaterThan(0);
    expect(queued).toHaveLength(0);
  });

  it('accepts authenticated remediation callbacks by enqueuing durable finalization', async () => {
    const queued: MessageSendRequest<unknown>[][] = [];
    const response = await worker.fetch(
      new Request(
        `https://example.test/internal/security-remediation-callback/${REMEDIATION_ATTEMPT_ID}?attempt=${ATTEMPT_TOKEN}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Callback-Token': await remediationCallbackTokenFor(),
          },
          body: JSON.stringify({
            sessionId: 'session-123',
            cloudAgentSessionId: 'agent-123',
            executionId: 'exec-123',
            status: 'completed',
            lastAssistantMessageText:
              '{"status":"pr_opened","prUrl":"https://github.com/kilo/repo/pull/1","summary":"Opened draft PR","validation":[]}',
          }),
        }
      ),
      {
        ENVIRONMENT: 'development',
        CALLBACK_TOKEN_SECRET: { get: async () => CALLBACK_SECRET },
        REMEDIATION_CALLBACK_QUEUE: {
          sendBatch: async (batch: Iterable<MessageSendRequest<unknown>>) => {
            queued.push([...batch]);
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(202);
    expect(queued[0]?.[0]?.body).toMatchObject({
      attemptId: REMEDIATION_ATTEMPT_ID,
      attemptToken: ATTEMPT_TOKEN,
      payload: { status: 'completed' },
    });
  });
});
